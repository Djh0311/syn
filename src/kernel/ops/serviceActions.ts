import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ClipHubQueryRequest,
  ClipHubQueryResponse,
  G4CallRequest,
  G4CallResponse,
  IntelRadarQueryRequest,
  IntelRadarQueryResponse,
  OpsBackupRunRequest,
  OpsBackupRunResponse,
  OpsServiceActionRequest,
  OpsServiceActionResponse,
} from "../../shared/protocol";
import { assertNotKillingPoracodeHost } from "../../infra/gateway/gavelGate";
import { getBackupStatus, runIncrementalBackup } from "../backup";
import { collectAllowedOpsHosts, resolveUserEnvConfig } from "../userEnvConfig";
import { invalidateDevStateCache } from "./devState";
import {
  execCommandDetailed,
  isIsolatedTestRuntime,
  isWsl,
  runRemoteOpsCommand,
  safePath,
  validateServiceTarget,
  type DetailedRunner,
  type OpsMachineId,
  type Runner,
} from "./io";
import { assertSafeTarget, inventoryLines, isCredentialPath, maskKnownSecrets } from "./opsSanitizeGuard";
import { loadRuntimeSettings } from "../config";

export const DEFAULT_G4_HEALTH_URL = process.env.SYN_G4_GATEWAY_URL?.trim() || "";

export interface OpsActionExecDeps {
  dataDir?: string;
  runner?: Runner;
  detailedRunner?: DetailedRunner;
  timeoutMs?: number;
  preferTailscale?: boolean;
  knownSecrets?: readonly string[];
}

const ACTION_LABELS: Record<OpsServiceActionRequest["action"], string> = {
  status: "状态查询",
  restart: "重启",
  start: "启动",
  stop: "停止",
};

function sanitizeText(text: string, knownSecrets?: readonly string[]): string {
  return maskKnownSecrets(text, knownSecrets);
}

function tryParseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function defaultLocalMachine(): OpsMachineId | undefined {
  if (process.platform === "darwin") return "mac";
  if (isWsl()) return "win-wsl";
  return undefined;
}

function buildServiceCommand(
  input: OpsServiceActionRequest,
  isLocal: boolean,
): string[] {
  const target = validateServiceTarget(input.target);
  assertSafeTarget(target);
  switch (input.source) {
    case "systemd-system": {
      if (input.action === "status") {
        return ["systemctl", "status", "--no-pager", "-n", "10", target];
      }
      if (isLocal && process.getuid?.() === 0) {
        return ["systemctl", input.action, target];
      }
      return ["sudo", "-n", "systemctl", input.action, target];
    }
    case "systemd-user": {
      if (input.action === "status") {
        return ["systemctl", "--user", "status", "--no-pager", "-n", "10", target];
      }
      return ["systemctl", "--user", input.action, target];
    }
    case "docker": {
      if (input.action === "status") {
        return ["docker", "inspect", "--format", "{{.State.Status}}", target];
      }
      return ["docker", input.action, target];
    }
    case "launchd": {
      if (input.action === "status") {
        return ["launchctl", "list", target];
      }
      if (input.action === "restart") {
        return ["launchctl", "kickstart", "-k", target];
      }
      return ["launchctl", input.action, target];
    }
  }
}

/**
 * Resolve short/full hexadecimal Docker container ID to its container name (without leading '/')
 * so gavel checks can catch core/production containers invoked by ID.
 */
export async function resolveDockerContainerNameForGavel(
  host: OpsMachineId,
  target: string,
  deps?: OpsActionExecDeps & { localMachine?: OpsMachineId },
): Promise<string | null> {
  if (!collectAllowedOpsHosts(deps?.dataDir).has(host)) return null;
  const trimmed = target.trim();
  if (!/^(?:sha256:)?[0-9a-f]{6,64}$/i.test(trimmed)) return null;
  const argv = ["docker", "inspect", "--format", "{{.Name}}", trimmed];
  const localHost = deps?.localMachine ?? defaultLocalMachine();
  const isLocal = host === localHost;
  try {
    const res = isLocal
      ? await execCommandDetailed(argv[0], argv.slice(1), {
          runner: deps?.runner,
          detailedRunner: deps?.detailedRunner,
          timeoutMs: deps?.timeoutMs,
        })
      : await runRemoteOpsCommand(host, argv, {
          dataDir: deps?.dataDir,
          runner: deps?.runner,
          detailedRunner: deps?.detailedRunner,
          timeoutMs: deps?.timeoutMs,
          preferTailscale: deps?.preferTailscale,
          mutating: false,
          knownSecrets: deps?.knownSecrets,
        });
    if (!res.ok) return null;
    const firstLine = res.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
    const normalized = firstLine.replace(/^\/+/, "");
    if (!normalized || normalized === "<no value>") return null;
    return normalized;
  } catch {
    return null;
  }
}

/**
 * Execute a service status query or lifecycle action locally or over SSH/Tailscale.
 */
export async function executeOpsServiceAction(
  input: OpsServiceActionRequest,
  deps?: OpsActionExecDeps & { localMachine?: OpsMachineId },
): Promise<OpsServiceActionResponse> {
  if (!collectAllowedOpsHosts(deps?.dataDir).has(input.host)) {
    throw Object.assign(new Error("未知主机"), { statusCode: 400, status: 400 });
  }
  const target = validateServiceTarget(input.target);
  assertSafeTarget(target);

  const localHost = deps?.localMachine ?? defaultLocalMachine();
  const isLocal = input.host === localHost;
  const argv = buildServiceCommand({ ...input, target }, isLocal);
  const label = ACTION_LABELS[input.action];
  const mutating = input.action !== "status";
  if (mutating) {
    const targetLower = target.normalize("NFKC").toLowerCase();
    if (targetLower.includes("poracode") || targetLower.includes("winwslbridge")) {
      assertNotKillingPoracodeHost(`kill ${targetLower}`);
    }
  }

  if (isLocal) {
    const startedAt = Date.now();
    const res = await execCommandDetailed(argv[0], argv.slice(1), {
      runner: deps?.runner,
      detailedRunner: deps?.detailedRunner,
      timeoutMs: deps?.timeoutMs,
    });
    const stdout = sanitizeText(res.stdout, deps?.knownSecrets);
    const stderr = sanitizeText(res.stderr, deps?.knownSecrets);
    return {
      ok: res.ok,
      host: input.host,
      resolvedHost: "local",
      transport: "local",
      source: input.source,
      target,
      action: input.action,
      exitCode: res.code,
      stdout,
      stderr,
      durationMs: Math.max(0, Date.now() - startedAt),
      summary: res.ok
        ? `本机 ${input.source} 服务 ${target} ${label}成功`
        : res.timedOut && mutating
          ? `本机 ${input.source} 服务 ${target} ${label}执行超时，状态未知（未重放）（退出码 ${res.code}）`
          : `本机 ${input.source} 服务 ${target} ${label}失败（退出码 ${res.code}）`,
    };
  }

  const res = await runRemoteOpsCommand(input.host, argv, {
    dataDir: deps?.dataDir,
    runner: deps?.runner,
    detailedRunner: deps?.detailedRunner,
    timeoutMs: deps?.timeoutMs,
    preferTailscale: deps?.preferTailscale,
    mutating,
    knownSecrets: deps?.knownSecrets,
  });

  return {
    ok: res.ok,
    host: input.host,
    resolvedHost: res.resolvedHost,
    transport: res.transport,
    source: input.source,
    target,
    action: input.action,
    exitCode: res.code,
    stdout: res.stdout,
    stderr: res.stderr,
    durationMs: res.durationMs,
    summary: res.ok
      ? `${input.host}（${res.resolvedHost}）上 ${input.source} 服务 ${target} ${label}成功`
      : res.timedOut && mutating
        ? `${input.host}（${res.resolvedHost}）上 ${input.source} 服务 ${target} ${label}执行超时，远端状态未知（未重放）`
        : `${input.host}（${res.resolvedHost}）上 ${input.source} 服务 ${target} ${label}失败（退出码 ${res.code}）`,
  };
}

function resolveLocalBinary(candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!candidate.includes("/") && !candidate.includes("\\")) {
      const pathEntries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
      for (const dir of pathEntries) {
        const full = path.join(dir, candidate);
        const st = fs.lstatSync(full, { throwIfNoEntry: false });
        if (st && !st.isSymbolicLink() && st.isFile()) return full;
      }
      continue;
    }
    const st = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (st && !st.isSymbolicLink() && st.isFile()) return candidate;
  }
  return null;
}

const G4_ALLOWED_FLAGS: Record<G4CallRequest["action"], ReadonlySet<string>> = {
  health: new Set([]),
  describe: new Set([]),
  status: new Set(["pool", "jobId", "account"]),
  accounts: new Set(["account"]),
  instances: new Set(["pool", "account"]),
  ledger: new Set(["pool", "account"]),
  queue: new Set(["pool", "jobId", "clientId"]),
  results: new Set(["jobId"]),
  history: new Set(["pool", "jobId", "account"]),
  wake: new Set(["pool", "account", "endpoint"]),
  stop: new Set(["pool", "endpoint", "account", "all", "force"]),
  cancel: new Set(["jobId", "pool", "force"]),
  hold: new Set(["pool", "account", "endpoint"]),
  unhold: new Set(["pool", "account", "endpoint"]),
  submit: new Set(["pool", "profile", "prompt", "clientId"]),
};

export function assertG4CallActionArgs(input: G4CallRequest): void {
  const allowed = G4_ALLOWED_FLAGS[input.action];
  for (const key of ["pool", "jobId", "endpoint", "account", "clientId", "profile", "prompt", "all", "force"] as const) {
    const val = input[key];
    if (val !== undefined && val !== false && !allowed.has(key)) {
      throw Object.assign(new Error(`g4-call ${input.action} 不允许参数 ${key}`), { statusCode: 400, status: 400 });
    }
  }
}

/**
 * Invoke local `g4-call` CLI via execFile (no shell), or probe Tailscale HTTP health fallback.
 */
export async function executeG4Call(
  input: G4CallRequest,
  deps?: {
    dataDir?: string;
    machine?: string;
    healthUrl?: string;
    runner?: Runner;
    detailedRunner?: DetailedRunner;
    fetchFn?: typeof fetch;
    binPaths?: string[];
    timeoutMs?: number;
    knownSecrets?: readonly string[];
  },
): Promise<G4CallResponse> {
  const startedAt = Date.now();
  const argv: string[] = [input.action];
  assertG4CallActionArgs(input);
  const safeArg = (value: string, label: string) => {
    if (!value || value.startsWith("-") || value.includes("..") || /[\s\x00-\x1f\x7f;&|\x60$<>()[\]{}'"\\]/.test(value) || !/^[A-Za-z0-9_./:@%+-]+$/.test(value)) {
      throw Object.assign(new Error(label + " 包含非法字符"), { statusCode: 400, status: 400 });
    }
    return value;
  };
  if (input.pool !== undefined) {
    const pool = safeArg(input.pool, "pool");
    assertSafeTarget(pool);
    argv.push("--pool", pool);
  }
  if (input.jobId !== undefined) {
    const jobId = safeArg(input.jobId, "jobId");
    assertSafeTarget(jobId);
    argv.push("--job-id", jobId);
  }
  for (const [key, flag, label] of [["endpoint", "--endpoint", "endpoint"], ["account", "--account", "account"], ["clientId", "--client-id", "clientId"], ["profile", "--profile", "profile"]] as const) {
    const value = input[key];
    if (value !== undefined) argv.push(flag, safeArg(value, label));
  }
  if (input.prompt !== undefined) {
    if (input.prompt.length > 20_000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(input.prompt)) {
      throw Object.assign(new Error("prompt 包含非法字符"), { statusCode: 400, status: 400 });
    }
    argv.push("--prompt", input.prompt);
  }
  if (input.all) argv.push("--all");
  if (input.force) argv.push("--force");
  if (input.action === "describe") argv.push("--json");

  const g4Config = resolveUserEnvConfig(deps?.dataDir).ops.remoteServices.g4;
  const rawConfiguredBin = deps?.dataDir ? loadRuntimeSettings(deps.dataDir).ops?.remoteServices?.g4?.cliCommand?.trim() : undefined;
  const configuredBin =
    rawConfiguredBin && !rawConfiguredBin.startsWith("-") && !rawConfiguredBin.includes("..") && !/[\s\x00-\x1f\x7f;&|\x60$<>()[\]{}'"\\]/.test(rawConfiguredBin) && /^[a-zA-Z0-9_./:@+-]+$/.test(rawConfiguredBin)
      ? rawConfiguredBin
      : undefined;
  const candidates = deps?.binPaths ?? (isIsolatedTestRuntime() ? [] : [
    path.join(os.homedir(), ".local/bin/g4-call"),
    "/usr/local/bin/g4-call",
  ]);
  const hasMockRunner = Boolean(deps?.runner || deps?.detailedRunner);
  const existingBin = resolveLocalBinary(candidates);
  const binToRun = configuredBin ?? existingBin ?? (hasMockRunner && deps?.binPaths === undefined ? "g4-call" : null);

  if (binToRun) {
    const res = await execCommandDetailed(binToRun, argv, {
      runner: deps?.runner,
      detailedRunner: deps?.detailedRunner,
      timeoutMs: deps?.timeoutMs,
    });
    if (!res.enoent) {
      const raw = sanitizeText(res.stdout, deps?.knownSecrets);
      const stderr = sanitizeText(res.stderr, deps?.knownSecrets);
      const data = tryParseJson(raw);
      return {
        ok: res.ok,
        action: input.action,
        machine: "local",
        transport: "local-cli",
        exitCode: res.code,
        ...(data !== undefined ? { data } : {}),
        raw,
        ...(stderr ? { stderr } : {}),
        durationMs: Math.max(0, Date.now() - startedAt),
        summary: res.ok
          ? `g4-call ${input.action} 执行成功`
          : `g4-call ${input.action} 执行失败（退出码 ${res.code}）`,
      };
    }
  }

  const g4HealthUrl = deps?.healthUrl?.trim() || g4Config?.healthUrl?.trim() || DEFAULT_G4_HEALTH_URL;
  const g4Machine = deps?.machine?.trim() || g4Config?.machine?.trim() || "remote";

  if (input.action === "health" && g4HealthUrl) {
    const fetchFn = deps?.fetchFn ?? fetch;
    try {
      const resp = await fetchFn(g4HealthUrl, {
        signal: AbortSignal.timeout(deps?.timeoutMs ?? 5000),
      });
      const wwwAuth = resp.headers.get("www-authenticate") ?? "";
      const body = sanitizeText(await resp.text().catch(() => ""), deps?.knownSecrets);
      const alive = resp.status === 200 || (resp.status === 401 && /gpu-gateway/i.test(wwwAuth));
      const parsed = tryParseJson(body);
      return {
        ok: alive,
        action: input.action,
        machine: g4Machine,
        transport: "http-tailscale",
        exitCode: alive ? 0 : 1,
        data: parsed ?? { status: resp.status, ...(wwwAuth ? { realm: wwwAuth } : {}) },
        raw: body,
        durationMs: Math.max(0, Date.now() - startedAt),
        summary: alive
          ? `G4 网关（${g4HealthUrl}）探测存活`
          : `G4 网关 HTTP 探测异常（状态码 ${resp.status}）`,
      };
    } catch (error) {
      const errMsg = sanitizeText(error instanceof Error ? error.message : String(error), deps?.knownSecrets);
      return {
        ok: false,
        action: input.action,
        machine: g4Machine,
        transport: "http-tailscale",
        exitCode: 1,
        raw: "",
        stderr: errMsg,
        durationMs: Math.max(0, Date.now() - startedAt),
        summary: `G4 网关 HTTP 探测失败：${errMsg}`,
      };
    }
  }

  return {
    ok: false,
    action: input.action,
    machine: "local",
    transport: "local-cli",
    exitCode: 127,
    raw: "",
    stderr: "未找到 g4-call 可执行文件，且未配置远端 G4 网关",
    durationMs: Math.max(0, Date.now() - startedAt),
    summary: g4HealthUrl
      ? `本机未找到 g4-call，无法执行 ${input.action}`
      : "未配置该远端运维服务，请在 ~/.syn-v2/settings.json 中配置 ops.remoteServices",
  };
}

interface ClipLocalItem {
  id: string;
  title: string;
  path: string;
  updatedAt?: string;
  snippet?: string;
  status?: string;
}

function scanLocalClips(
  kbDir?: string,
  query?: string,
  limit = 20,
  knownSecrets?: readonly string[],
): { dirExists: boolean; totalCount: number; items: ClipLocalItem[] } {
  if (!kbDir) return { dirExists: false, totalCount: 0, items: [] };
  const candidates = [path.resolve(kbDir, "../02-Topics"), path.join(kbDir, "02-Topics")];
  let topicsDir: string | undefined;
  for (const candidate of candidates) {
    try {
      const checked = safePath(candidate);
      const st = fs.lstatSync(checked, { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && st.isDirectory()) {
        topicsDir = checked;
        break;
      }
    } catch {
      /* ignore invalid or symlink candidate */
    }
  }
  if (!topicsDir) {
    return { dirExists: false, totalCount: 0, items: [] };
  }

  const q = query?.trim().toLowerCase() ?? "";
  const allEntries = fs
    .readdirSync(topicsDir, { withFileTypes: true })
    .filter((entry) => /^(?:剪藏|随手记)-.*\.md$/.test(entry.name) && !isCredentialPath(entry.name));

  const matched: Array<ClipLocalItem & { mtimeMs: number }> = [];
  for (const entry of allEntries) {
    const filePath = path.join(topicsDir, entry.name);
    const fstat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!fstat || fstat.isSymbolicLink() || !fstat.isFile()) continue;

    let text = "";
    try {
      const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const buf = Buffer.allocUnsafe(8192);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        text = maskKnownSecrets(buf.subarray(0, bytesRead).toString("utf8"), knownSecrets);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      continue;
    }

    const lines = text.split(/\r?\n/);
    const heading = lines.find((l) => /^#\s+/.test(l))?.replace(/^#\s+/, "").trim();
    const title = heading || entry.name.replace(/\.md$/, "");
    const relPath = path.posix.join("02-Topics", entry.name);
    if (q && !title.toLowerCase().includes(q) && !relPath.toLowerCase().includes(q) && !text.toLowerCase().includes(q)) {
      continue;
    }

    const snippetLine =
      (q ? lines.find((l) => l.toLowerCase().includes(q)) : undefined) ??
      lines.find((l) => l.trim() && !l.trim().startsWith("#") && !l.trim().startsWith("---"));
    const snippet = snippetLine ? snippetLine.trim().slice(0, 160) : undefined;

    matched.push({
      id: entry.name,
      title,
      path: relPath,
      updatedAt: fstat.mtime.toISOString(),
      ...(snippet ? { snippet } : {}),
      status: "local",
      mtimeMs: fstat.mtimeMs,
    });
  }

  matched.sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id));
  return {
    dirExists: true,
    totalCount: allEntries.length,
    items: matched.slice(0, limit).map(({ mtimeMs: _mtime, ...item }) => item),
  };
}

/**
 * Query or restart Clip Hub on configured remote host, using local KB 02-Topics first for recent/search.
 */
export async function executeClipHubQuery(
  input: ClipHubQueryRequest,
  deps?: OpsActionExecDeps & { kbDir?: string; machine?: string; service?: string; spoolDir?: string },
): Promise<ClipHubQueryResponse> {
  const startedAt = Date.now();
  const limit = Math.min(50, Math.max(1, input.limit ?? 20));
  const clipCfg = resolveUserEnvConfig(deps?.dataDir).ops.remoteServices.clipHub;
  const targetMachine = deps?.machine?.trim() || clipCfg?.machine?.trim();
  const targetService = deps?.service?.trim() || clipCfg?.service?.trim() || "clip-hub.service";
  const spoolDir = (deps?.spoolDir?.trim() || clipCfg?.spoolDir?.trim())?.replace(/\/+$/, "");

  const unconfiguredResponse = (detail = "未配置该远端运维服务，请在 ~/.syn-v2/settings.json 中配置 ops.remoteServices"): ClipHubQueryResponse => ({
    ok: false,
    action: input.action,
    machine: targetMachine ?? "unconfigured",
    transport: "local",
    items: [],
    raw: "",
    durationMs: Math.max(0, Date.now() - startedAt),
    summary: detail,
  });

  if (input.action === "restart") {
    if (!targetMachine) return unconfiguredResponse();
    const res = await executeOpsServiceAction(
      { host: targetMachine, source: "systemd-system", target: targetService, action: "restart" },
      deps,
    );
    return {
      ok: res.ok,
      action: input.action,
      machine: targetMachine,
      transport: res.transport,
      ...(res.ok ? { serviceActive: true } : {}),
      raw: res.stdout || res.stderr,
      durationMs: res.durationMs,
      summary: res.ok
        ? `Clip Hub（${targetService}）重启成功`
        : res.summary.includes("未重放")
          ? `Clip Hub（${targetService}）重启执行超时，远端状态未知（未重放）`
          : `Clip Hub 重启失败（退出码 ${res.exitCode}）`,
    };
  }

  if (input.action === "status") {
    if (!targetMachine) return unconfiguredResponse();
    const res = await runRemoteOpsCommand(targetMachine, ["systemctl", "is-active", targetService], {
      dataDir: deps?.dataDir,
      runner: deps?.runner,
      detailedRunner: deps?.detailedRunner,
      timeoutMs: deps?.timeoutMs,
      preferTailscale: deps?.preferTailscale,
      mutating: false,
      knownSecrets: deps?.knownSecrets,
    });
    const serviceActive = res.ok && res.stdout.trim() === "active";
    const localSummary = scanLocalClips(deps?.kbDir, undefined, limit, deps?.knownSecrets);
    const localNote = localSummary.dirExists ? `，本地 02-Topics 共 ${localSummary.totalCount} 篇剪藏/随手记` : "";
    return {
      ok: res.ok,
      action: input.action,
      machine: targetMachine,
      transport: res.transport,
      serviceActive,
      ...(localSummary.items.length ? { items: localSummary.items } : {}),
      raw: res.stdout || res.stderr,
      durationMs: res.durationMs,
      summary: `${serviceActive ? "Clip Hub 运行中" : "Clip Hub 未运行"}（${res.resolvedHost}）${localNote}`,
    };
  }

  if (input.action === "failed") {
    if (!targetMachine || !spoolDir) return unconfiguredResponse();
    const failedDir = `${spoolDir}/failed`;
    const res = await runRemoteOpsCommand(targetMachine, ["ls", "-1t", failedDir], {
      dataDir: deps?.dataDir,
      runner: deps?.runner,
      detailedRunner: deps?.detailedRunner,
      timeoutMs: deps?.timeoutMs,
      preferTailscale: deps?.preferTailscale,
      mutating: false,
      knownSecrets: deps?.knownSecrets,
    });
    const items = res.ok
      ? inventoryLines(res.stdout)
          .slice(0, limit)
          .map((name) => ({
            id: name,
            title: name,
            path: `${failedDir}/${name}`,
            status: "failed",
          }))
      : [];
    return {
      ok: res.ok,
      action: input.action,
      machine: targetMachine,
      transport: res.transport,
      items,
      raw: res.stdout || res.stderr,
      durationMs: res.durationMs,
      summary: res.ok
        ? `Clip Hub 失败队列共 ${items.length} 项`
        : `Clip Hub 失败队列读取失败（退出码 ${res.code}）`,
    };
  }

  // list_recent / search: prefer local KB 02-Topics first (zero network wait).
  const local = scanLocalClips(deps?.kbDir, input.query, limit, deps?.knownSecrets);
  if (local.items.length > 0) {
    return {
      ok: true,
      action: input.action,
      machine: "local",
      transport: "local",
      items: local.items,
      durationMs: Math.max(0, Date.now() - startedAt),
      summary: `在本地知识库 02-Topics 找到 ${local.items.length} 篇剪藏/随手记`,
    };
  }

  if (!targetMachine || !spoolDir) {
    return unconfiguredResponse("本地知识库 02-Topics 未找到匹配项，且未配置远端 Clip Hub 服务");
  }

  const doneDir = `${spoolDir}/done`;
  try {
    const res = await runRemoteOpsCommand(targetMachine, ["ls", "-1t", doneDir], {
      dataDir: deps?.dataDir,
      runner: deps?.runner,
      detailedRunner: deps?.detailedRunner,
      timeoutMs: deps?.timeoutMs,
      preferTailscale: deps?.preferTailscale,
      mutating: false,
      knownSecrets: deps?.knownSecrets,
    });
    const q = input.query?.trim().toLowerCase() ?? "";
    const items = res.ok
      ? inventoryLines(res.stdout)
          .filter((name) => !q || name.toLowerCase().includes(q))
          .slice(0, limit)
          .map((name) => ({
            id: name,
            title: name,
            path: `${doneDir}/${name}`,
            status: "done",
          }))
      : [];
    return {
      ok: res.ok,
      action: input.action,
      machine: targetMachine,
      transport: res.transport,
      items,
      raw: res.stdout || res.stderr,
      durationMs: res.durationMs,
      summary: res.ok
        ? `Clip Hub 远端已完成目录共匹配 ${items.length} 项`
        : `Clip Hub 远端目录读取失败（退出码 ${res.code}）`,
    };
  } catch (error) {
    return {
      ok: false,
      action: input.action,
      machine: targetMachine,
      transport: "local",
      items: [],
      raw: error instanceof Error ? error.message : String(error),
      durationMs: Math.max(0, Date.now() - startedAt),
      summary: `本地知识库 02-Topics 未找到匹配项，且无法连接 ${targetMachine}：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function filterCandidatesData(parsed: unknown, query?: string, limit = 20): unknown {
  if (parsed === undefined) return undefined;
  const q = query?.trim().toLowerCase() ?? "";
  const sliceArr = (arr: unknown[]) => {
    const filtered = q
      ? arr.filter((item) => JSON.stringify(item).toLowerCase().includes(q))
      : arr;
    return filtered.slice(0, limit);
  };
  if (Array.isArray(parsed)) return sliceArr(parsed);
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.candidates)) {
      return { ...obj, candidates: sliceArr(obj.candidates) };
    }
    if (Array.isArray(obj.items)) {
      return { ...obj, items: sliceArr(obj.items) };
    }
  }
  return parsed;
}

/**
 * Query or trigger Intel Radar services/timers on the configured remote host.
 */
export async function executeIntelRadarQuery(
  input: IntelRadarQueryRequest,
  deps?: OpsActionExecDeps & {
    kbDir?: string;
    machine?: string;
    dir?: string;
    service?: string;
    timers?: string[];
  },
): Promise<IntelRadarQueryResponse> {
  const startedAt = Date.now();
  const limit = Math.min(50, Math.max(1, input.limit ?? 20));
  const radarCfg = resolveUserEnvConfig(deps?.dataDir).ops.remoteServices.intelRadar;
  const targetMachine = deps?.machine?.trim() || radarCfg?.machine?.trim();
  const radarDir = (deps?.dir?.trim() || radarCfg?.dir?.trim())?.replace(/\/+$/, "");
  const collectService = deps?.service?.trim() || radarCfg?.service?.trim() || "intel-radar-collect.service";
  const customTimers = deps?.timers?.length ? deps.timers : radarCfg?.timers?.length ? radarCfg.timers : undefined;
  const timerUnits = customTimers ?? [
    "intel-radar-collect.timer",
    "intel-radar-x-discovery.timer",
    "intel-radar-archive-retry.timer",
    "intel-radar-claim-watch.timer",
  ];

  if (!targetMachine) {
    return {
      ok: false,
      action: input.action,
      machine: "unconfigured",
      transport: "local",
      raw: "",
      durationMs: Math.max(0, Date.now() - startedAt),
      summary: "未配置该远端运维服务，请在 ~/.syn-v2/settings.json 中配置 ops.remoteServices",
    };
  }

  let argv: string[];
  let mutating = false;

  switch (input.action) {
    case "collect":
      argv = ["sudo", "-n", "systemctl", "start", "--no-block", collectService];
      mutating = true;
      break;
    case "restart_timers":
      argv = ["sudo", "-n", "systemctl", "restart", ...timerUnits];
      mutating = true;
      break;
    case "status":
    case "timers":
      argv = ["systemctl", "list-timers", "--all", "--no-pager", ...(customTimers ?? ["intel-radar-*"])];
      break;
    case "digest_status":
    case "claim_status":
    case "candidates": {
      if (!radarDir) {
        return {
          ok: false,
          action: input.action,
          machine: targetMachine,
          transport: "local",
          raw: "",
          durationMs: Math.max(0, Date.now() - startedAt),
          summary: "未配置该远端运维服务目录，请在 ~/.syn-v2/settings.json 中配置 ops.remoteServices.intelRadar.dir",
        };
      }
      if (input.action === "digest_status") {
        argv = [`${radarDir}/.venv/bin/python`, "-m", "intel_radar", "digest-status"];
      } else if (input.action === "claim_status") {
        argv = [`${radarDir}/.venv/bin/python`, "-m", "intel_radar", "claim-status"];
      } else {
        argv = ["head", "-c", "2097152", `${radarDir}/output/candidates/candidates_latest.json`];
      }
      break;
    }
  }

  const res = await runRemoteOpsCommand(targetMachine, argv, {
    dataDir: deps?.dataDir,
    runner: deps?.runner,
    detailedRunner: deps?.detailedRunner,
    timeoutMs: deps?.timeoutMs,
    preferTailscale: deps?.preferTailscale,
    mutating,
    knownSecrets: deps?.knownSecrets,
  });

  let data: unknown = undefined;
  if (input.action === "digest_status" || input.action === "claim_status") {
    data = tryParseJson(res.stdout);
  } else if (input.action === "candidates") {
    data = filterCandidatesData(tryParseJson(res.stdout), input.query, limit);
  }

  const actionSummaries: Record<IntelRadarQueryRequest["action"], string> = {
    collect: res.ok
      ? "已触发 Intel Radar 一轮采集"
      : res.timedOut
        ? "触发采集执行超时，远端状态未知（未重放）"
        : `触发采集失败（退出码 ${res.code}）`,
    restart_timers: res.ok
      ? "已重启 Intel Radar 全部定时器"
      : res.timedOut
        ? "重启定时器执行超时，远端状态未知（未重放）"
        : `重启定时器失败（退出码 ${res.code}）`,
    status: res.ok ? "Intel Radar 定时器状态查询完成" : `定时器状态查询失败（退出码 ${res.code}）`,
    timers: res.ok ? "Intel Radar 定时器列表查询完成" : `定时器列表查询失败（退出码 ${res.code}）`,
    digest_status: res.ok ? "Intel Radar 日报状态查询完成" : `日报状态查询失败（退出码 ${res.code}）`,
    claim_status: res.ok ? "Intel Radar 认领状态查询完成" : `认领状态查询失败（退出码 ${res.code}）`,
    candidates: res.ok ? "Intel Radar 候选列表读取完成" : `候选列表读取失败（退出码 ${res.code}）`,
  };

  return {
    ok: res.ok,
    action: input.action,
    machine: targetMachine,
    transport: res.transport,
    ...(data !== undefined ? { data } : {}),
    raw: res.stdout || res.stderr,
    durationMs: res.durationMs,
    summary: actionSummaries[input.action],
  };
}

/**
 * Run incremental backup locked to `<dataDir>/backup/latest` and invalidate dev-state cache.
 */
export async function executeOpsBackupRun(
  dataDir: string,
  input?: OpsBackupRunRequest,
  deps?: {
    runBackup?: typeof runIncrementalBackup;
    verifyBackup?: typeof getBackupStatus;
  },
): Promise<OpsBackupRunResponse> {
  const startedAt = Date.now();
  const resolvedDataDir = safePath(dataDir);
  const destDir = path.join(resolvedDataDir, "backup", "latest");
  const runBackup = deps?.runBackup ?? runIncrementalBackup;
  const verifyBackup = deps?.verifyBackup ?? getBackupStatus;

  const result = runBackup({ dataDir: resolvedDataDir, destDir });
  const verify = Boolean(input?.verify);
  const status = verifyBackup({ dataDir: resolvedDataDir, destDir, verify });
  const verified = verify ? status.integrityOk === true : undefined;
  const ok = !verify || verified === true;

  if (ok) {
    invalidateDevStateCache(resolvedDataDir);
  }

  return {
    ok,
    destDir: result.backupDir,
    filesCopied: result.copiedCount,
    ...(status.exists ? { bytesCopied: status.totalBytes } : {}),
    ...(verified !== undefined ? { verified } : {}),
    durationMs: Math.max(0, Date.now() - startedAt),
    ranAt: new Date().toISOString(),
    summary: ok
      ? `Syn 增量备份完成：写入 ${result.backupDir}（复制 ${result.copiedCount} 个，未变 ${result.unchangedCount} 个${verify ? "，完整性校验通过" : ""}）`
      : `Syn 增量备份已写入 ${result.backupDir}，但完整性校验失败`,
  };
}
