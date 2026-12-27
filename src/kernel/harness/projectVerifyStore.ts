import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  ProjectVerifyCommandSchema,
  ProjectVerifyRunRecordSchema,
  UpsertProjectVerifyCommandRequestSchema,
  type ActiveProjectVerifyRun,
  type ProjectHarnessVerifyState,
  type ProjectVerifyCommand,
  type ProjectVerifyCommandKind,
  type ProjectVerifyCommandScope,
  type ProjectVerifyLogResponse,
  type ProjectVerifyOverallStatus,
  type ProjectVerifyRunRecord,
  type ProjectVerifySummary,
  type RunProjectVerifyRequest,
  type RunProjectVerifyResponse,
  type UpsertProjectVerifyCommandInput,
} from "../../shared/contracts/projectHarnessVerify";
import { createPublicStreamSanitizer } from "../../shared/redaction";
import { httpError } from "../db";
import { assertNotKillingPoracodeHost } from "../gavelGate";
import { killProcessTree, spawnDetachedProcess, watchProcessTree } from "../processTree";
import { computeProjectBusinessFingerprint, type ProjectBusinessFingerprint } from "./businessFingerprint";
import { createVerifyOutputParser } from "./verifyOutputParser";

const DEFAULT_VERIFY_TIMEOUT_MS = 300_000;
const MAX_VERIFY_TIMEOUT_MS = 600_000;
const MAX_VERIFY_LOG_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_STORED_RUNS = 100;
const RECENT_RUNS_LIMIT = 30;
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const PersistedVerifyFileSchema = z.object({
  version: z.literal(1).default(1),
  commands: z.array(ProjectVerifyCommandSchema).default([]),
  latestRunIdByCommandId: z.record(z.string(), z.string().nullable()).default({}),
  runs: z.array(ProjectVerifyRunRecordSchema).default([]),
});
type PersistedVerifyFile = z.infer<typeof PersistedVerifyFileSchema>;

const activeRunsByProject = new Map<string, Map<string, ActiveProjectVerifyRun>>();

function assertSafeId(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || !SAFE_SEGMENT_RE.test(trimmed) || trimmed.includes("..")) {
    throw httpError(400, `无效的 ${label}`);
  }
  return trimmed;
}

function ensureSafeDir(baseDir: string, segments: readonly string[]): string {
  const absBase = path.resolve(baseDir);
  fs.mkdirSync(absBase, { recursive: true, mode: 0o700 });
  const baseStat = fs.lstatSync(absBase);
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw httpError(403, "数据目录包含非法软链接");
  }
  let cursor = fs.realpathSync(absBase);
  for (const seg of segments) {
    assertSafeId(seg, "目录名");
    cursor = path.join(cursor, seg);
    const st = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!st) {
      fs.mkdirSync(cursor, { mode: 0o700 });
    } else if (st.isSymbolicLink() || !st.isDirectory()) {
      throw httpError(403, `验收存储目录安全校验失败: ${seg}`);
    }
  }
  return cursor;
}

function assertSafeFileTarget(dirAbs: string, fileName: string): string {
  assertSafeId(fileName, "文件名");
  const fullPath = path.join(dirAbs, fileName);
  const st = fs.lstatSync(fullPath, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1)) {
    throw httpError(403, `验收存储文件为软链接或非普通文件: ${fileName}`);
  }
  return fullPath;
}

function atomicWriteSecretFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        console.warn("[projectVerifyStore] close temp failed:", closeErr);
      }
    }
    if (fs.lstatSync(tmpPath, { throwIfNoEntry: false })) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (unlinkErr) {
        console.warn("[projectVerifyStore] unlink temp failed:", unlinkErr);
      }
    }
    throw err;
  }
}

function readPersistedStore(dataDir: string, projectId: string): PersistedVerifyFile {
  const safeProj = assertSafeId(projectId, "projectId");
  const dir = ensureSafeDir(dataDir, ["modules", "harness-verify"]);
  const filePath = assertSafeFileTarget(dir, `${safeProj}.json`);
  if (!fs.lstatSync(filePath, { throwIfNoEntry: false })) {
    return { version: 1, commands: [], latestRunIdByCommandId: {}, runs: [] };
  }
  const raw = fs.readFileSync(filePath, "utf8");
  try {
    return PersistedVerifyFileSchema.parse(JSON.parse(raw));
  } catch (err) {
    console.warn("[projectVerifyStore] persisted store corrupted:", safeProj, err);
    throw httpError(500, "项目验收记录文件损坏，请检查后再操作");
  }
}

function writePersistedStore(dataDir: string, projectId: string, state: PersistedVerifyFile): void {
  const safeProj = assertSafeId(projectId, "projectId");
  const dir = ensureSafeDir(dataDir, ["modules", "harness-verify"]);
  const filePath = assertSafeFileTarget(dir, `${safeProj}.json`);
  const protectedIds = new Set(
    Object.values(state.latestRunIdByCommandId).filter((v): v is string => typeof v === "string" && v.length > 0),
  );
  const keptRuns: ProjectVerifyRunRecord[] = [];
  for (const r of state.runs) {
    if (keptRuns.length < MAX_STORED_RUNS || protectedIds.has(r.runId)) {
      keptRuns.push(r);
    }
  }
  atomicWriteSecretFile(filePath, JSON.stringify({ ...state, version: 1, runs: keptRuns }, null, 2) + "\n");
}

/** Immutable digest binding a registered command's execution payload for Gavel approval tickets. */
export function computeVerifyCommandDigest(params: {
  commandId: string;
  command: string;
  kind: ProjectVerifyCommandKind;
  scope: ProjectVerifyCommandScope;
  cwd: string;
}): string {
  const canonical = JSON.stringify({
    commandId: params.commandId,
    command: params.command,
    kind: params.kind,
    scope: params.scope,
    cwd: path.resolve(params.cwd),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export interface ResolvedVerifyCommandForGavel {
  projectId: string;
  commandId: string;
  name: string;
  kind: ProjectVerifyCommandKind;
  scope: ProjectVerifyCommandScope;
  command: string;
  cwd: string;
  commandDigest: string;
}

/** Resolve a registered command for routerGavel pre-check without trusting raw request payloads. */
export function resolveProjectVerifyCommandForGavel(
  dataDir: string,
  projectId: string,
  projectCwd: string,
  commandId: string,
): ResolvedVerifyCommandForGavel | null {
  if (!projectId || !commandId) return null;
  let store: PersistedVerifyFile;
  try {
    store = readPersistedStore(dataDir, projectId);
  } catch {
    return null;
  }
  const cmd = store.commands.find((c) => c.commandId === commandId);
  if (!cmd) return null;
  const resolvedCwd = path.resolve(projectCwd);
  return {
    projectId,
    commandId: cmd.commandId,
    name: cmd.name,
    kind: cmd.kind,
    scope: cmd.scope,
    command: cmd.command,
    cwd: resolvedCwd,
    commandDigest: computeVerifyCommandDigest({
      commandId: cmd.commandId,
      command: cmd.command,
      kind: cmd.kind,
      scope: cmd.scope,
      cwd: resolvedCwd,
    }),
  };
}

export function getActiveProjectVerifyRuns(projectId: string): ActiveProjectVerifyRun[] {
  const map = activeRunsByProject.get(projectId);
  return map ? Array.from(map.values()) : [];
}

export function hasActiveProjectVerifyRuns(projectId: string): boolean {
  const map = activeRunsByProject.get(projectId);
  return Boolean(map && map.size > 0);
}

function computeRunStale(run: ProjectVerifyRunRecord, currentFp: ProjectBusinessFingerprint): boolean {
  if (run.mutatedDuringRun === true) return true;
  if (!currentFp.available || !currentFp.worktreeFingerprint || !run.worktreeFingerprint) return true;
  return run.worktreeFingerprint !== currentFp.worktreeFingerprint;
}

function hydrateRun(run: ProjectVerifyRunRecord, currentFp: ProjectBusinessFingerprint): ProjectVerifyRunRecord {
  return {
    ...run,
    staleAfterCodeEdit: computeRunStale(run, currentFp),
  };
}

function buildVerifySummary(
  commands: readonly ProjectVerifyCommand[],
  latestRunsByCommandId: Record<string, ProjectVerifyRunRecord | null>,
  activeRuns: readonly ActiveProjectVerifyRun[],
  currentFp: ProjectBusinessFingerprint,
): ProjectVerifySummary {
  const totalCommands = commands.length;
  const fullCommands = commands.filter((c) => c.scope === "full");
  const fullTestCommands = fullCommands.filter((c) => c.kind === "test");
  const gaps: string[] = [];

  let passedCommands = 0;
  let failedCommands = 0;
  let staleCommands = 0;
  let missingCommands = 0;
  let latestRanAt: string | null = null;
  let anyFail = false;
  let anyZeroFail = false;
  let anyIncomplete = false;
  let anyStale = false;
  let hasTestCounts = false;
  let totalPassedTests = 0;
  let totalFailedTests = 0;
  let totalSkippedTests = 0;

  if (!currentFp.available) {
    gaps.push("当前项目目录不是可用 Git 仓库或业务代码指纹不可用，无法判定验收是否过期");
  }
  if (totalCommands === 0) {
    gaps.push("尚未登记任何验收命令");
  } else {
    if (fullCommands.length === 0) {
      gaps.push("当前仅有局部范围（partial）命令，缺少全量验收命令（scope: full）");
    } else if (fullTestCommands.length === 0) {
      gaps.push("缺少全量测试命令（kind: test, scope: full），仅靠静态检查不能算完整验收通过");
    }
  }

  for (const cmd of commands) {
    const run = latestRunsByCommandId[cmd.commandId] ?? null;
    if (!run) {
      missingCommands++;
      gaps.push(`命令「${cmd.name}」尚未运行过`);
      continue;
    }
    if (!latestRanAt || run.ranAt > latestRanAt) latestRanAt = run.ranAt;
    if (cmd.kind === "test") {
      if (run.passedCount !== null && run.passedCount !== undefined) {
        hasTestCounts = true;
        totalPassedTests += run.passedCount;
      }
      if (run.failedCount !== null && run.failedCount !== undefined) {
        hasTestCounts = true;
        totalFailedTests += run.failedCount;
      }
      if (run.skippedCount !== null && run.skippedCount !== undefined) {
        hasTestCounts = true;
        totalSkippedTests += run.skippedCount;
      }
    }

    if (run.status === "fail" || run.status === "error") {
      failedCommands++;
      anyFail = true;
      gaps.push(`命令「${cmd.name}」最近一次运行失败（exitCode=${run.exitCode}）`);
    } else if (run.status === "zero_tests_fail") {
      failedCommands++;
      anyZeroFail = true;
      gaps.push(`命令「${cmd.name}」退出 0 但触发零用例/全跳过拦截`);
    } else if (run.status === "incomplete_evidence") {
      failedCommands++;
      anyIncomplete = true;
      gaps.push(`命令「${cmd.name}」退出 0 但未能解析证实通过用例数`);
    } else if (run.staleAfterCodeEdit) {
      staleCommands++;
      anyStale = true;
      gaps.push(`命令「${cmd.name}」的验收结果在代码改动后已过期，需重新运行`);
    } else if (run.evidenceComplete === false) {
      failedCommands++;
      anyIncomplete = true;
      gaps.push(`命令「${cmd.name}」缺少完整验收证据`);
    } else {
      passedCommands++;
    }
  }

  const fullAllRan = fullCommands.every((c) => Boolean(latestRunsByCommandId[c.commandId]));
  const fullAllFreshPass =
    fullCommands.length > 0 &&
    fullTestCommands.length > 0 &&
    fullCommands.every((c) => {
      const r = latestRunsByCommandId[c.commandId];
      return Boolean(r && r.status === "pass" && r.evidenceComplete !== false && !r.staleAfterCodeEdit);
    });

  let overallStatus: ProjectVerifyOverallStatus;
  let statusLabel: string;
  if (totalCommands === 0) {
    overallStatus = "unconfigured";
    statusLabel = "未配置验收命令";
  } else if (activeRuns.length > 0) {
    overallStatus = "running";
    statusLabel = "验收运行中";
  } else if (anyFail) {
    overallStatus = "fail";
    statusLabel = "验收未通过";
  } else if (anyZeroFail) {
    overallStatus = "zero_tests_fail";
    statusLabel = "零用例假绿已拦截";
  } else if (anyIncomplete) {
    overallStatus = "incomplete_evidence";
    statusLabel = "缺少通过用例实证";
  } else if (missingCommands === totalCommands) {
    overallStatus = "never_run";
    statusLabel = "尚未运行";
  } else if (fullCommands.length === 0) {
    overallStatus = "partial_scope";
    statusLabel = "仅有局部范围命令";
  } else if (fullTestCommands.length === 0) {
    overallStatus = "checks_only";
    statusLabel = "仅检查项（缺全量测试）";
  } else if (!fullAllRan) {
    overallStatus = "partial_missing";
    statusLabel = "仍有全量命令未运行";
  } else if (!currentFp.available || anyStale || !fullAllFreshPass) {
    overallStatus = "stale";
    statusLabel = "代码已改动，需重跑验收";
  } else {
    overallStatus = "pass";
    statusLabel = "验收通过";
  }

  return {
    overallStatus,
    statusLabel,
    totalCommands,
    fullGateCommands: fullCommands.length,
    passedCommands,
    failedCommands,
    staleCommands,
    missingCommands,
    latestRanAt,
    totalPassedTests: hasTestCounts ? totalPassedTests : null,
    totalFailedTests: hasTestCounts ? totalFailedTests : null,
    totalSkippedTests: hasTestCounts ? totalSkippedTests : null,
    staleAfterCodeEdit: anyStale || (!currentFp.available && totalCommands > 0 && missingCommands < totalCommands),
    gaps,
  };
}

export function getProjectHarnessVerifyState(
  dataDir: string,
  projectId: string,
  projectCwd: string,
): ProjectHarnessVerifyState {
  const persisted = readPersistedStore(dataDir, projectId);
  const currentFp = computeProjectBusinessFingerprint(projectCwd, dataDir, projectId);
  const runsById = new Map(persisted.runs.map((r) => [r.runId, hydrateRun(r, currentFp)]));

  const latestRunsByCommandId: Record<string, ProjectVerifyRunRecord | null> = {};
  for (const cmd of persisted.commands) {
    const latestId = persisted.latestRunIdByCommandId[cmd.commandId] ?? null;
    latestRunsByCommandId[cmd.commandId] = latestId ? (runsById.get(latestId) ?? null) : null;
  }

  const recentRuns = persisted.runs.slice(0, RECENT_RUNS_LIMIT).map((r) => hydrateRun(r, currentFp));
  const activeRuns = getActiveProjectVerifyRuns(projectId);
  const summary = buildVerifySummary(persisted.commands, latestRunsByCommandId, activeRuns, currentFp);

  return {
    projectId,
    currentGitHead: currentFp.gitHead,
    currentWorktreeFingerprint: currentFp.worktreeFingerprint,
    fingerprintAvailable: currentFp.available,
    commands: persisted.commands,
    latestRunsByCommandId,
    recentRuns,
    activeRuns,
    summary,
  };
}

export function createProjectVerifyCommand(
  dataDir: string,
  projectId: string,
  projectCwd: string,
  rawInput: UpsertProjectVerifyCommandInput,
): { command: ProjectVerifyCommand; state: ProjectHarnessVerifyState } {
  const parsed = UpsertProjectVerifyCommandRequestSchema.parse(rawInput);
  assertNotKillingPoracodeHost(parsed.command);
  const persisted = readPersistedStore(dataDir, projectId);
  const commandId = parsed.commandId ? assertSafeId(parsed.commandId, "commandId") : `verify-${randomUUID().slice(0, 8)}`;
  if (persisted.commands.some((c) => c.commandId === commandId)) {
    throw httpError(409, `验收命令 ID 已存在: ${commandId}`);
  }
  const nowIso = new Date().toISOString();
  const created: ProjectVerifyCommand = {
    commandId,
    name: parsed.name,
    kind: parsed.kind,
    scope: parsed.scope,
    command: parsed.command,
    timeoutMs: parsed.timeoutMs ?? null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  persisted.commands.push(created);
  persisted.latestRunIdByCommandId[commandId] = null;
  writePersistedStore(dataDir, projectId, persisted);
  return { command: created, state: getProjectHarnessVerifyState(dataDir, projectId, projectCwd) };
}

export function updateProjectVerifyCommand(
  dataDir: string,
  projectId: string,
  projectCwd: string,
  commandId: string,
  rawInput: UpsertProjectVerifyCommandInput,
): { command: ProjectVerifyCommand; state: ProjectHarnessVerifyState } {
  const parsed = UpsertProjectVerifyCommandRequestSchema.parse(rawInput);
  assertNotKillingPoracodeHost(parsed.command);
  const persisted = readPersistedStore(dataDir, projectId);
  const idx = persisted.commands.findIndex((c) => c.commandId === commandId);
  if (idx < 0) throw httpError(404, "未找到已登记的验收命令");

  const prev = persisted.commands[idx]!;
  const semanticsChanged = prev.command !== parsed.command || prev.kind !== parsed.kind || prev.scope !== parsed.scope;
  const updated: ProjectVerifyCommand = {
    ...prev,
    name: parsed.name,
    kind: parsed.kind,
    scope: parsed.scope,
    command: parsed.command,
    timeoutMs: parsed.timeoutMs ?? null,
    updatedAt: new Date().toISOString(),
  };
  persisted.commands[idx] = updated;
  if (semanticsChanged) {
    persisted.latestRunIdByCommandId[commandId] = null;
  }
  writePersistedStore(dataDir, projectId, persisted);
  return { command: updated, state: getProjectHarnessVerifyState(dataDir, projectId, projectCwd) };
}

export function deleteProjectVerifyCommand(
  dataDir: string,
  projectId: string,
  projectCwd: string,
  commandId: string,
): { ok: true; state: ProjectHarnessVerifyState } {
  const persisted = readPersistedStore(dataDir, projectId);
  const idx = persisted.commands.findIndex((c) => c.commandId === commandId);
  if (idx < 0) throw httpError(404, "未找到已登记的验收命令");
  persisted.commands.splice(idx, 1);
  delete persisted.latestRunIdByCommandId[commandId];
  // Runs history is intentionally preserved!
  writePersistedStore(dataDir, projectId, persisted);
  return { ok: true, state: getProjectHarnessVerifyState(dataDir, projectId, projectCwd) };
}

function buildSanitizedCommandEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (key.startsWith("SYN_V2_")) continue;
    env[key] = val;
  }
  return env;
}

function buildShellInvocation(command: string): { bin: string; args: string[] } {
  if (process.platform === "win32") {
    return { bin: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", command] };
  }
  return { bin: "/bin/sh", args: ["-c", command] };
}

export async function runProjectVerifyCommand(
  dataDir: string,
  projectId: string,
  projectCwd: string,
  req: RunProjectVerifyRequest,
  opts?: { expectedCommandDigest?: string; signal?: AbortSignal },
): Promise<RunProjectVerifyResponse> {
  const safeProj = assertSafeId(projectId, "projectId");
  const persisted = readPersistedStore(dataDir, safeProj);
  const cmd = persisted.commands.find((c) => c.commandId === req.commandId);
  if (!cmd) {
    throw httpError(opts?.expectedCommandDigest ? 409 : 404, "未找到已登记的验收命令");
  }
  assertNotKillingPoracodeHost(cmd.command);

  const commandDigest = computeVerifyCommandDigest({
    commandId: cmd.commandId,
    command: cmd.command,
    kind: cmd.kind,
    scope: cmd.scope,
    cwd: projectCwd,
  });
  if (opts?.expectedCommandDigest && opts.expectedCommandDigest !== commandDigest) {
    throw httpError(409, "验收命令在审批后已变更，请重新发起");
  }

  let projectActive = activeRunsByProject.get(safeProj);
  if (!projectActive) {
    projectActive = new Map();
    activeRunsByProject.set(safeProj, projectActive);
  }

  // Idempotency via runRequestId (active or completed)
  if (req.runRequestId) {
    for (const active of projectActive.values()) {
      if (active.runRequestId === req.runRequestId && active.commandId === cmd.commandId) {
        return {
          deduplicated: true,
          inProgress: true,
          run: null,
          activeRun: active,
          state: getProjectHarnessVerifyState(dataDir, safeProj, projectCwd),
        };
      }
    }
    const priorRun = persisted.runs.find(
      (r) => r.runRequestId === req.runRequestId && r.commandId === cmd.commandId,
    );
    if (priorRun) {
      const state = getProjectHarnessVerifyState(dataDir, safeProj, projectCwd);
      const hydrated = hydrateRun(priorRun, {
        available: state.fingerprintAvailable,
        gitHead: state.currentGitHead,
        worktreeFingerprint: state.currentWorktreeFingerprint,
      });
      return {
        deduplicated: true,
        inProgress: false,
        run: hydrated,
        activeRun: null,
        state,
      };
    }
  }

  if (projectActive.has(cmd.commandId)) {
    throw httpError(409, `验收命令「${cmd.name}」正在运行中，请等待本次运行完成`);
  }

  const runId = `vrun-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const activeRun: ActiveProjectVerifyRun = {
    runId,
    runRequestId: req.runRequestId ?? null,
    commandId: cmd.commandId,
    name: cmd.name,
    kind: cmd.kind,
    commandDigest,
    startedAt,
  };
  projectActive.set(cmd.commandId, activeRun);

  try {
    const beforeFp = computeProjectBusinessFingerprint(projectCwd, dataDir, safeProj);
    const parser = createVerifyOutputParser();
    const sanitizer = createPublicStreamSanitizer();
    const logChunks: Buffer[] = [];
    let logBytes = 0;
    let logTruncated = false;

    const appendSanitizedLog = (text: string): void => {
      if (!text || logTruncated) return;
      const buf = Buffer.from(text, "utf8");
      if (logBytes + buf.length <= MAX_VERIFY_LOG_BYTES) {
        logChunks.push(buf);
        logBytes += buf.length;
      } else {
        const remaining = MAX_VERIFY_LOG_BYTES - logBytes;
        if (remaining > 0) {
          logChunks.push(buf.subarray(0, remaining));
          logBytes += remaining;
        }
        logTruncated = true;
      }
    };

    const { bin, args } = buildShellInvocation(cmd.command);
    const timeoutMs = Math.min(cmd.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS, MAX_VERIFY_TIMEOUT_MS);
    const child = spawnDetachedProcess(bin, args, path.resolve(projectCwd), buildSanitizedCommandEnv(), true);
    watchProcessTree(child);
    child.stdin?.end();

    let timedOut = false;
    let spawnError = false;
    let exitCode = -1;

    const onChunk = (buf: Buffer) => {
      const text = buf.toString("utf8");
      // Always feed full output to parser BEFORE any 2 MiB truncation!
      parser.push(text);
      appendSanitizedLog(sanitizer.push(text));
    };
    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      timedOut = true;
      void killProcessTree(child).catch((err) => {
        console.warn("[projectVerifyStore] abort killProcessTree failed:", err);
      });
    };
    if (opts?.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    await new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        appendSanitizedLog(`\n[syn-verify] 超时（>${timeoutMs}ms），已终止进程树\n`);
        void killProcessTree(child)
          .catch((err) => {
            console.warn("[projectVerifyStore] timeout killProcessTree failed:", err);
          })
          .finally(() => resolve());
      }, timeoutMs);
      timer.unref?.();

      child.once("error", (err) => {
        spawnError = true;
        appendSanitizedLog(`\n[syn-verify] 启动失败: ${err.message}\n`);
        resolve();
      });
      child.once("close", (code, sig) => {
        if (typeof code === "number") exitCode = code;
        else if (sig) exitCode = 128;
        resolve();
      });
    });

    if (timer) clearTimeout(timer);
    if (opts?.signal) opts.signal.removeEventListener("abort", onAbort);

    appendSanitizedLog(sanitizer.flush());
    if (logTruncated) {
      logChunks.push(Buffer.from("\n[syn-verify] 日志超过 2 MiB 上限，后续输出已截断（完整输出已由解析器统计）\n", "utf8"));
    }

    const logDir = ensureSafeDir(dataDir, ["modules", "harness-verify", "logs", safeProj]);
    const logFileName = `${runId}.log`;
    const logAbs = assertSafeFileTarget(logDir, logFileName);
    atomicWriteSecretFile(logAbs, Buffer.concat(logChunks).toString("utf8"));
    const logRelPath = `modules/harness-verify/logs/${safeProj}/${logFileName}`;

    const afterFp = computeProjectBusinessFingerprint(projectCwd, dataDir, safeProj);
    const mutatedDuringRun =
      !beforeFp.available ||
      !afterFp.available ||
      !beforeFp.worktreeFingerprint ||
      !afterFp.worktreeFingerprint ||
      beforeFp.worktreeFingerprint !== afterFp.worktreeFingerprint;

    const parsedOutput = parser.finish({
      kind: cmd.kind,
      exitCode,
      timedOut,
      spawnError,
    });

    const record: ProjectVerifyRunRecord = {
      runId,
      runRequestId: req.runRequestId ?? null,
      commandId: cmd.commandId,
      name: cmd.name,
      kind: cmd.kind,
      scope: cmd.scope,
      command: cmd.command,
      gitHead: beforeFp.gitHead,
      worktreeFingerprint: beforeFp.worktreeFingerprint,
      ranAt: new Date().toISOString(),
      durationMs: Math.max(0, Date.now() - startedAtMs),
      exitCode,
      testCount: parsedOutput.testCount,
      passedCount: parsedOutput.passedCount,
      failedCount: parsedOutput.failedCount,
      skippedCount: parsedOutput.skippedCount,
      zeroTestGuard: parsedOutput.zeroTestGuard,
      status: parsedOutput.status,
      staleAfterCodeEdit: computeRunStale(
        {
          mutatedDuringRun,
          worktreeFingerprint: beforeFp.worktreeFingerprint,
        } as ProjectVerifyRunRecord,
        afterFp,
      ),
      evidenceComplete: parsedOutput.evidenceComplete,
      mutatedDuringRun,
      logRelPath,
    };

    const latestStore = readPersistedStore(dataDir, safeProj);
    latestStore.runs.unshift(record);
    const stillSameCmd = latestStore.commands.find(
      (c) =>
        c.commandId === cmd.commandId &&
        computeVerifyCommandDigest({
          commandId: c.commandId,
          command: c.command,
          kind: c.kind,
          scope: c.scope,
          cwd: projectCwd,
        }) === commandDigest,
    );
    if (stillSameCmd) {
      latestStore.latestRunIdByCommandId[cmd.commandId] = record.runId;
    }
    writePersistedStore(dataDir, safeProj, latestStore);

    // Clear active run BEFORE computing returned state so summary reflects the finished run!
    projectActive.delete(cmd.commandId);
    if (projectActive.size === 0) activeRunsByProject.delete(safeProj);

    const nextState = getProjectHarnessVerifyState(dataDir, safeProj, projectCwd);
    return {
      deduplicated: false,
      inProgress: false,
      run: hydrateRun(record, afterFp),
      activeRun: null,
      state: nextState,
    };
  } finally {
    const cur = activeRunsByProject.get(safeProj);
    if (cur?.get(cmd.commandId)?.runId === runId) {
      cur.delete(cmd.commandId);
      if (cur.size === 0) activeRunsByProject.delete(safeProj);
    }
  }
}

export function readProjectVerifyLog(dataDir: string, projectId: string, runId: string): ProjectVerifyLogResponse {
  const safeProj = assertSafeId(projectId, "projectId");
  const safeRun = assertSafeId(runId, "runId");
  const persisted = readPersistedStore(dataDir, safeProj);
  const run = persisted.runs.find((r) => r.runId === safeRun);
  if (!run) throw httpError(404, "未找到对应的验收运行记录");

  const logDir = ensureSafeDir(dataDir, ["modules", "harness-verify", "logs", safeProj]);
  const logAbs = assertSafeFileTarget(logDir, `${safeRun}.log`);
  const st = fs.lstatSync(logAbs, { throwIfNoEntry: false });
  if (!st || !st.isFile()) {
    throw httpError(404, "该次验收日志已不存在或已被清理");
  }
  const content = fs.readFileSync(logAbs, "utf8");
  const truncated = content.includes("[syn-verify] 日志超过 2 MiB 上限");
  return {
    runId: run.runId,
    commandId: run.commandId,
    content,
    truncated,
  };
}
