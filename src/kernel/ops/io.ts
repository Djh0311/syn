import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { inventoryLines, isCredentialPath, maskKnownSecrets } from "./opsSanitizeGuard";
import { resolveExecutableAsync } from "../eventLoopYield";
export type Runner = (file: string, args: string[], cwd?: string) => Promise<string>;
export interface RunDetailedResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}
export type DetailedRunner = (file: string, args: string[], cwd?: string) => Promise<RunDetailedResult>;
export interface CommandExecResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}
export type InputCommandRunner = (
  file: string,
  args: string[],
  opts: { cwd?: string; stdinData: Buffer; timeoutMs?: number },
) => Promise<CommandExecResult & { enoent?: boolean }>;
const MAX_SSH_INPUT_BYTES = 8 * 1024 * 1024;
const execute = promisify(execFile);
export const runDetailed: DetailedRunner = async (file, args, cwd) => {
  try {
    const target = await resolveExecutableAsync(file);
    if (!target) {
      return { ok: false, code: null, stdout: "", stderr: "", error: `spawn ${file} ENOENT` };
    }
    const execution = execute(target, args, {
      cwd,
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
    });
    execution.child.stdin?.end();
    const { stdout, stderr } = await execution;
    return { ok: true, code: 0, stdout, stderr };
  } catch (error) {
    const result = error as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown };
    return {
      ok: false,
      code: typeof result.code === "number" ? result.code : null,
      stdout: typeof result.stdout === "string" ? result.stdout : "",
      stderr: typeof result.stderr === "string" ? result.stderr : "",
      error: typeof result.message === "string" ? result.message : String(error),
    };
  }
};
export interface CrontabReadResult {
  status: "ok" | "empty" | "error";
  lines: string[];
  error?: string;
}
export async function readCrontab(
  exec: (file: string, args: string[]) => Promise<string>,
  detailedExec?: (file: string, args: string[]) => Promise<RunDetailedResult>,
): Promise<CrontabReadResult> {
  let res: RunDetailedResult;
  if (detailedExec) {
    res = await detailedExec("crontab", ["-l"]);
  } else if (exec === run) {
    res = await runDetailed("crontab", ["-l"]);
  } else {
    try {
      const stdout = await exec("crontab", ["-l"]);
      res = { ok: true, code: 0, stdout, stderr: "" };
    } catch (error) {
      const e = error as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown };
      res = {
        ok: false,
        code: typeof e.code === "number" ? e.code : 1,
        stdout: typeof e.stdout === "string" ? e.stdout : "",
        stderr: typeof e.stderr === "string" ? e.stderr : "",
        error: e instanceof Error ? e.message : String(error),
      };
    }
  }
  const combined = [res.stderr, res.stdout, res.error].filter(Boolean).join("\n");
  if (!res.ok) {
    if (/\bno crontab for\b/i.test(combined)) {
      return { status: "empty", lines: [] };
    }
    return {
      status: "error",
      lines: [],
      error: res.stderr.trim() || res.error || "crontab 读取失败",
    };
  }
  const nonComment = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  if (
    nonComment.length === 0 ||
    (/\bno crontab for\b/i.test(combined) && nonComment.every((l) => /\bno crontab for\b/i.test(l)))
  ) {
    return { status: "empty", lines: [] };
  }
  const lines = inventoryLines(nonComment.join("\n"));
  return lines.length ? { status: "ok", lines } : { status: "empty", lines: [] };
}
export const run: Runner = async (file, args, cwd) => {
  try {
    const target = await resolveExecutableAsync(file);
    if (!target) throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: "ENOENT" });
    const execution = execute(target, args, {
      cwd,
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
    });
    execution.child.stdin?.end();
    const { stdout, stderr } = await execution;
    const dockerLogs =
      (file === "docker" && args[0] === "logs") ||
      (file === "ssh" && args.includes("docker") && args.includes("logs"));
    return dockerLogs && stderr ? stdout + (stdout.endsWith("\n") || !stdout ? "" : "\n") + stderr : stdout;
  } catch (error) {
    // lsof exits 1 for unmatched PIDs, including batches with valid rows.
    const result = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    if (
      (file === "lsof" || (file === "ssh" && args.includes("lsof"))) &&
      result.code === 1 &&
      typeof result.stdout === "string" &&
      !result.stderr
    )
      return result.stdout;
    throw Error("只读命令失败：" + file);
  }
};
export async function runWithTimeout(
  file: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number } = {},
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? 15000;
  try {
    const target = await resolveExecutableAsync(file);
    if (!target) throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: "ENOENT" });
    const execution = execute(target, args, {
      cwd: opts.cwd,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
    });
    execution.child.stdin?.end();
    const { stdout } = await execution;
    return stdout;
  } catch (error) {
    const e = error as { killed?: unknown; signal?: unknown; code?: unknown; message?: unknown };
    const timedOut =
      e?.killed === true ||
      e?.signal === "SIGTERM" ||
      e?.code === "ETIMEDOUT" ||
      (typeof e?.code !== "number" &&
        /\btimed?\s+out\b|Connection timed out|Operation timed out/i.test(String(e?.message ?? "")));
    throw Object.assign(new Error(timedOut ? `命令超时：${file}` : `只读命令失败：${file}`), {
      timedOut,
      cause: error,
    });
  }
}
export function safePath(file: string) {
  const resolved = path.resolve(file);
  if (isCredentialPath(resolved)) throw Error("禁止访问凭据路径");
  for (let dir = resolved; ; dir = path.dirname(dir)) {
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error("禁止符号链接");
    if (dir === path.dirname(dir)) break;
  }
  return resolved;
}
export function optionalText(file: string) {
  const target = safePath(file);
  return fs.statSync(target, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(target, "utf8") : null;
}
export function entries(dir: string) {
  return fs.existsSync(safePath(dir)) ? fs.readdirSync(dir, { withFileTypes: true }) : [];
}
export async function entriesAsync(dir: string) {
  try {
    return await fs.promises.readdir(safePath(dir), { withFileTypes: true });
  } catch {
    return [];
  }
}
export function day(date: Date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}
import { OpsMachineIds as machines } from "../../shared/protocol";
import { collectAllowedOpsHosts, resolveUserEnvConfig } from "../userEnvConfig";
export { machines };
export type OpsMachineId = string;
export const SAFE_SERVICE_TARGET_RE = /^[a-zA-Z0-9_][a-zA-Z0-9_.@:-]{0,127}$/;
const SAFE_UNQUOTED_TOKEN_RE = /^[a-zA-Z0-9_./:@-]+$/;
const SSH_TRANSPORT_FAILURE_RE =
  /Connection timed out|Operation timed out|Connection refused|No route to host|Could not resolve hostname|Network is unreachable|Connection reset by peer|Connection closed by remote host/i;

export function validateServiceTarget(target: string): string {
  if (
    typeof target !== "string" ||
    !target ||
    target.includes("..") ||
    /\s/.test(target) ||
    !SAFE_SERVICE_TARGET_RE.test(target)
  ) {
    throw Object.assign(new Error("服务标识无效"), { statusCode: 400, status: 400 });
  }
  return target;
}

export function shellQuote(arg: string): string {
  if (typeof arg !== "string" || arg.includes("\0")) {
    throw Object.assign(new Error("命令参数包含非法空字节"), { statusCode: 400, status: 400 });
  }
  return "'" + arg.replaceAll("'", "'\\''") + "'";
}

/** Quote a remote SSH shell argument while preserving leading POSIX `~/` home-directory expansion. */
export function quoteRemoteArg(arg: string): string {
  if (typeof arg !== "string" || arg.includes("\0")) {
    throw Object.assign(new Error("命令参数包含非法空字节"), { statusCode: 400, status: 400 });
  }
  if (arg === "~") return "~";
  if (arg.startsWith("~/")) {
    const rest = arg.slice(2);
    return SAFE_UNQUOTED_TOKEN_RE.test(rest) ? arg : `~/${shellQuote(rest)}`;
  }
  return SAFE_UNQUOTED_TOKEN_RE.test(arg) ? arg : shellQuote(arg);
}

export function isSshTransportFailure(
  res: { code: number | null; stderr: string; timedOut?: boolean },
  opts?: { mutating?: boolean },
): boolean {
  if (opts?.mutating === true) {
    return res.code === 255 && res.timedOut !== true;
  }
  if (res.timedOut === true || res.code === 255) return true;
  if (res.code === null) return SSH_TRANSPORT_FAILURE_RE.test(res.stderr ?? "");
  return false;
}

export async function execCommandDetailed(
  file: string,
  args: string[],
  opts?: {
    cwd?: string;
    runner?: Runner;
    detailedRunner?: DetailedRunner;
    timeoutMs?: number;
  },
): Promise<CommandExecResult & { enoent?: boolean }> {
  if (opts?.detailedRunner) {
    try {
      const r = await opts.detailedRunner(file, args, opts.cwd);
      const timedOut =
        Boolean((r as { timedOut?: unknown }).timedOut) ||
        (r.code === null && /timed?\s*out|ETIMEDOUT|命令超时/i.test([r.stderr, r.error].filter(Boolean).join("\n")));
      const stderr = r.stderr || (!r.ok && r.error ? r.error : "");
      const explicitCode = typeof r.code === "number" ? r.code : null;
      const code =
        explicitCode !== null
          ? explicitCode
          : r.ok
            ? 0
            : timedOut || isSshTransportFailure({ code: null, stderr, timedOut })
              ? 255
              : 1;
      const enoent = r.error ? /\bENOENT\b/i.test(r.error) : false;
      return {
        ok: r.ok && code === 0 && !timedOut,
        code,
        stdout: r.stdout ?? "",
        stderr,
        timedOut,
        ...(enoent ? { enoent: true } : {}),
      };
    } catch (error) {
      const e = error as { code?: unknown; exitCode?: unknown; stdout?: unknown; stderr?: unknown; timedOut?: unknown; message?: unknown };
      const msg = error instanceof Error ? error.message : String(error);
      const stderr = typeof e?.stderr === "string" && e.stderr ? e.stderr : msg;
      const timedOut = e?.timedOut === true || e?.code === "ETIMEDOUT" || /命令超时/i.test(msg);
      const explicitCode = typeof e?.code === "number" ? e.code : typeof e?.exitCode === "number" ? e.exitCode : null;
      const code = explicitCode !== null ? explicitCode : timedOut || isSshTransportFailure({ code: null, stderr, timedOut }) ? 255 : 1;
      return {
        ok: false,
        code,
        stdout: typeof e?.stdout === "string" ? e.stdout : "",
        stderr,
        timedOut,
        ...(e?.code === "ENOENT" ? { enoent: true } : {}),
      };
    }
  }

  if (opts?.runner && opts.runner !== run) {
    try {
      const stdout = await opts.runner(file, args, opts.cwd);
      return { ok: true, code: 0, stdout: stdout ?? "", stderr: "", timedOut: false };
    } catch (error) {
      const e = error as {
        code?: unknown;
        exitCode?: unknown;
        stdout?: unknown;
        stderr?: unknown;
        timedOut?: unknown;
        killed?: unknown;
        signal?: unknown;
        message?: unknown;
      };
      const msg = error instanceof Error ? error.message : String(error);
      const rawStderr = typeof e?.stderr === "string" ? e.stderr : "";
      const stderr = rawStderr || msg;
      const timedOut =
        e?.timedOut === true ||
        e?.killed === true ||
        e?.signal === "SIGTERM" ||
        e?.code === "ETIMEDOUT" ||
        /命令超时/i.test(msg);
      const explicitCode = typeof e?.code === "number" ? e.code : typeof e?.exitCode === "number" ? e.exitCode : null;
      const code =
        explicitCode !== null
          ? explicitCode
          : timedOut || isSshTransportFailure({ code: null, stderr, timedOut })
            ? 255
            : 1;
      return {
        ok: false,
        code,
        stdout: typeof e?.stdout === "string" ? e.stdout : "",
        stderr,
        timedOut,
        ...(e?.code === "ENOENT" ? { enoent: true } : {}),
      };
    }
  }

  const timeoutMs = opts?.timeoutMs ?? 15000;
  try {
    const execution = execute(file, args, {
      cwd: opts?.cwd,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
    });
    execution.child.stdin?.end();
    const { stdout, stderr } = await execution;
    return { ok: true, code: 0, stdout, stderr, timedOut: false };
  } catch (error) {
    const e = error as {
      code?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      killed?: unknown;
      signal?: unknown;
      message?: unknown;
    };
    const timedOut =
      e?.killed === true ||
      e?.signal === "SIGTERM" ||
      e?.code === "ETIMEDOUT" ||
      (typeof e?.code !== "number" &&
        /\btimed?\s+out\b|Connection timed out|Operation timed out/i.test(String(e?.message ?? "")));
    const stdout = typeof e?.stdout === "string" ? e.stdout : "";
    const stderr =
      typeof e?.stderr === "string" && e.stderr
        ? e.stderr
        : typeof e?.message === "string"
          ? e.message
          : String(error);
    const code = typeof e?.code === "number" ? e.code : timedOut ? 255 : 1;
    return {
      ok: false,
      code,
      stdout,
      stderr,
      timedOut,
      ...(e?.code === "ENOENT" ? { enoent: true } : {}),
    };
  }
}

export async function runRemoteOpsCommand(
  host: OpsMachineId,
  remoteArgv: string[],
  opts?: {
    dataDir?: string;
    fallbackHost?: string;
    allowCustomHost?: boolean;
    runner?: Runner;
    detailedRunner?: DetailedRunner;
    timeoutMs?: number;
    preferTailscale?: boolean;
    mutating?: boolean;
    knownSecrets?: readonly string[];
  },
): Promise<{
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  resolvedHost: string;
  transport: "direct" | "tailscale";
  durationMs: number;
}> {
  const allowedHosts = collectAllowedOpsHosts(opts?.dataDir);
  if (!opts?.allowCustomHost && !allowedHosts.has(host)) {
    throw Object.assign(new Error("未知 SSH 主机"), { statusCode: 400, status: 400 });
  }
  if (!remoteArgv.length) {
    throw Object.assign(new Error("远端命令不能为空"), { statusCode: 400, status: 400 });
  }
  const quotedCmd = remoteArgv.map((arg) => quoteRemoteArg(arg)).join(" ");

  const startedAt = Date.now();
  const envFallbacks = resolveUserEnvConfig(opts?.dataDir).ops.sshFallbackHosts;
  const fallbackHost = opts?.fallbackHost ?? envFallbacks[host] ?? SSH_TAILSCALE_FALLBACK[host];
  let activeHost: string = opts?.preferTailscale && fallbackHost ? fallbackHost : host;
  let transport: "direct" | "tailscale" = opts?.preferTailscale && fallbackHost ? "tailscale" : "direct";

  let res = await execCommandDetailed(
    "ssh",
    sshArgs(activeHost, [quotedCmd], { dataDir: opts?.dataDir, allowCustomHost: opts?.allowCustomHost }),
    {
      runner: opts?.runner,
      detailedRunner: opts?.detailedRunner,
      timeoutMs: opts?.timeoutMs,
    },
  );

  const isMutating = opts?.mutating === true;
  // Never replay a remote command once SSH connected and the remote process ran (e.g. exit code 1),
  // and never replay a mutating command when SSH timed out (remote execution state is unknown).
  if (!res.ok && transport === "direct" && fallbackHost && isSshTransportFailure(res, { mutating: isMutating })) {
    activeHost = fallbackHost;
    transport = "tailscale";
    res = await execCommandDetailed(
      "ssh",
      sshArgs(activeHost, [quotedCmd], { dataDir: opts?.dataDir, allowCustomHost: opts?.allowCustomHost }),
      {
        runner: opts?.runner,
        detailedRunner: opts?.detailedRunner,
        timeoutMs: opts?.timeoutMs,
      },
    );
  }

  const stdout = maskKnownSecrets(res.stdout, opts?.knownSecrets);
  let stderr = maskKnownSecrets(res.stderr, opts?.knownSecrets);
  if (!res.ok && isMutating && res.timedOut) {
    const notice = "执行超时（结果未知，未重放）";
    stderr = stderr.includes(notice) ? stderr : stderr.trim() ? `${stderr}\n${notice}` : notice;
  }

  return {
    ok: res.ok,
    code: res.code,
    stdout,
    stderr,
    timedOut: res.timedOut,
    resolvedHost: activeHost,
    transport,
    durationMs: Math.max(0, Date.now() - startedAt),
  };
}

export function isIsolatedTestRuntime(): boolean {
  return Boolean(
    process.env.VITEST ||
      process.env.SYN_V2_ISOLATED_NETNS === "1" ||
      process.env.SYN_V2_TEST_ISOLATED === "1",
  );
}

function isSystemSshBinaryPath(resolvedPath: string): boolean {
  if (process.platform === "win32") {
    return /\\System32\\OpenSSH\\ssh\.exe$/i.test(resolvedPath);
  }
  return /^\/(?:usr\/(?:local\/)?s?bin|s?bin|opt\/homebrew\/bin|run\/current-system\/sw\/bin)\/ssh$/i.test(
    resolvedPath,
  );
}

export function isLocalFakeSshOnPath(envPath: string | undefined = process.env.PATH): boolean {
  if (process.env.SYN_V2_ALLOW_FAKE_SSH !== "1") return false;
  if (!envPath) return false;
  const exeName = process.platform === "win32" ? "ssh.exe" : "ssh";
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exeName);
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(candidate, { throwIfNoEntry: false });
    } catch {
      continue;
    }
    if (!st?.isFile()) continue;
    if (process.platform !== "win32") {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
      } catch {
        continue;
      }
    }
    let resolved = path.resolve(candidate);
    try {
      resolved = fs.realpathSync(candidate);
    } catch {
      /* keep resolved path */
    }
    return !isSystemSshBinaryPath(resolved);
  }
  return false;
}

export function assertIsolatedSshAllowed(
  host: string,
  options?: { hasInjectedRunner?: boolean; envPath?: string },
): void {
  if (!isIsolatedTestRuntime()) return;
  if (options?.hasInjectedRunner) return;
  if (!host || host === "local" || host === "localhost" || host === "127.0.0.1" || host === "::1") return;
  if (process.env.SYN_V2_ALLOW_FAKE_SSH === "1" && isLocalFakeSshOnPath(options?.envPath)) return;
  throw Object.assign(
    new Error(
      `隔离测试环境禁止向远端主机 ${host} 发起真实 SSH 连接（需注入 mock 或显式 SYN_V2_ALLOW_FAKE_SSH=1 的本地假 ssh）`,
    ),
    { statusCode: 503, status: 503, code: "isolated_ssh_blocked" },
  );
}

async function execCommandWithInputDetailed(
  file: string,
  args: string[],
  stdinData: Buffer,
  opts?: {
    cwd?: string;
    timeoutMs?: number;
    inputRunner?: InputCommandRunner;
  },
): Promise<CommandExecResult & { enoent?: boolean }> {
  if (opts?.inputRunner) {
    return opts.inputRunner(file, args, {
      cwd: opts.cwd,
      stdinData,
      timeoutMs: opts.timeoutMs,
    });
  }
  const timeoutMs = opts?.timeoutMs ?? 30000;
  try {
    const execution = execute(file, args, {
      cwd: opts?.cwd,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
    });
    execution.child.stdin?.on("error", () => {
      /* Child exited before consuming full stdin (e.g., immediate SSH 255). */
    });
    execution.child.stdin?.end(stdinData);
    const { stdout, stderr } = await execution;
    return { ok: true, code: 0, stdout, stderr, timedOut: false };
  } catch (error) {
    const e = error as {
      code?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      killed?: unknown;
      signal?: unknown;
      message?: unknown;
    };
    const timedOut =
      e?.killed === true ||
      e?.signal === "SIGTERM" ||
      e?.code === "ETIMEDOUT" ||
      (typeof e?.code !== "number" &&
        /\btimed?\s+out\b|Connection timed out|Operation timed out/i.test(String(e?.message ?? "")));
    const stdout = typeof e?.stdout === "string" ? e.stdout : "";
    const stderr =
      typeof e?.stderr === "string" && e.stderr
        ? e.stderr
        : typeof e?.message === "string"
          ? e.message
          : String(error);
    const code = typeof e?.code === "number" ? e.code : timedOut ? 255 : 1;
    return {
      ok: false,
      code,
      stdout,
      stderr,
      timedOut,
      ...(e?.code === "ENOENT" ? { enoent: true } : {}),
    };
  }
}

export async function runRemoteOpsCommandWithInput(
  host: OpsMachineId | string,
  remoteArgv: string[],
  stdinData: string | Buffer,
  opts?: {
    dataDir?: string;
    timeoutMs?: number;
    preferTailscale?: boolean;
    mutating?: boolean;
    noFallback?: boolean;
    fallbackHost?: string;
    knownSecrets?: readonly string[];
    serverAlive?: { intervalSec: number; countMax: number };
    connectTimeoutSec?: number;
    allowCustomHost?: boolean;
    inputRunner?: InputCommandRunner;
    maxInputBytes?: number;
  },
): Promise<{
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  resolvedHost: string;
  transport: "direct" | "tailscale";
  durationMs: number;
}> {
  const allowedHosts = collectAllowedOpsHosts(opts?.dataDir);
  const envFallbacks = resolveUserEnvConfig(opts?.dataDir).ops.sshFallbackHosts;
  const allFallbackValues = new Set([...Object.values(envFallbacks), ...Object.values(SSH_TAILSCALE_FALLBACK)]);
  if (!opts?.allowCustomHost && !allowedHosts.has(host) && !allFallbackValues.has(host)) {
    throw Object.assign(new Error("未知 SSH 主机"), { statusCode: 400, status: 400 });
  }
  if (!remoteArgv.length) {
    throw Object.assign(new Error("远端命令不能为空"), { statusCode: 400, status: 400 });
  }
  const maxBytes = opts?.maxInputBytes ?? MAX_SSH_INPUT_BYTES;
  const stdinBuf = Buffer.isBuffer(stdinData) ? stdinData : Buffer.from(stdinData, "utf8");
  if (stdinBuf.length > maxBytes) {
    throw Object.assign(new Error(`远端输入负载超过 ${maxBytes} 字节上限`), {
      statusCode: 413,
      status: 413,
      code: "payload_too_large",
    });
  }

  const quotedCmd = remoteArgv.map((arg) => quoteRemoteArg(arg)).join(" ");

  const startedAt = Date.now();
  const fallbackHost = opts?.fallbackHost ?? envFallbacks[host] ?? SSH_TAILSCALE_FALLBACK[host];
  const isTailscaleHost = allFallbackValues.has(host);
  let activeHost = opts?.preferTailscale && fallbackHost ? fallbackHost : host;
  let transport: "direct" | "tailscale" =
    isTailscaleHost || (Boolean(opts?.preferTailscale) && Boolean(fallbackHost)) ? "tailscale" : "direct";

  const invoke = async (targetHost: string) => {
    assertIsolatedSshAllowed(targetHost, { hasInjectedRunner: Boolean(opts?.inputRunner) });
    return execCommandWithInputDetailed(
      "ssh",
      sshArgs(targetHost, [quotedCmd], {
        dataDir: opts?.dataDir,
        serverAlive: opts?.serverAlive,
        connectTimeoutSec: opts?.connectTimeoutSec,
        allowCustomHost: opts?.allowCustomHost,
      }),
      stdinBuf,
      {
        timeoutMs: opts?.timeoutMs,
        inputRunner: opts?.inputRunner,
      },
    );
  };

  let res = await invoke(activeHost);

  const isMutating = opts?.mutating === true;
  if (
    !opts?.noFallback &&
    !res.ok &&
    transport === "direct" &&
    fallbackHost &&
    fallbackHost !== activeHost &&
    isSshTransportFailure(res, { mutating: isMutating })
  ) {
    activeHost = fallbackHost;
    transport = "tailscale";
    res = await invoke(activeHost);
  }

  const stdout = maskKnownSecrets(res.stdout, opts?.knownSecrets);
  let stderr = maskKnownSecrets(res.stderr, opts?.knownSecrets);
  if (!res.ok && isMutating && res.timedOut) {
    const notice = "执行超时（结果未知，未重放）";
    stderr = stderr.includes(notice) ? stderr : stderr.trim() ? `${stderr}\n${notice}` : notice;
  }

  return {
    ok: res.ok,
    code: res.code,
    stdout,
    stderr,
    timedOut: res.timedOut,
    resolvedHost: activeHost,
    transport,
    durationMs: Math.max(0, Date.now() - startedAt),
  };
}
export const SSH_TAILSCALE_FALLBACK: Readonly<Record<string, string>> = {};
export function sshArgs(
  host: string,
  remoteArgs: readonly string[] = [],
  opts?: {
    dataDir?: string;
    serverAlive?: { intervalSec: number; countMax: number };
    connectTimeoutSec?: number;
    allowCustomHost?: boolean;
  },
) {
  const allowed = collectAllowedOpsHosts(opts?.dataDir);
  if (!opts?.allowCustomHost && !allowed.has(host)) throw Error("未知 SSH 主机");
  const connectTimeout =
    opts?.connectTimeoutSec !== undefined && Number.isInteger(opts.connectTimeoutSec) && opts.connectTimeoutSec > 0
      ? opts.connectTimeoutSec
      : 5;
  const serverAliveArgs: string[] = [];
  if (opts?.serverAlive) {
    const { intervalSec, countMax } = opts.serverAlive;
    if (Number.isInteger(intervalSec) && intervalSec > 0 && Number.isInteger(countMax) && countMax > 0) {
      serverAliveArgs.push("-o", `ServerAliveInterval=${intervalSec}`, "-o", `ServerAliveCountMax=${countMax}`);
    }
  }
  return [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${connectTimeout}`,
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    ...serverAliveArgs,
    host,
    ...remoteArgs,
  ];
}

// Enumerate launchd labels without reading plist contents.
export async function launchdLabels(execute: Runner, local: boolean) {
  const dirs = [
    "/Library/LaunchAgents",
    "/Library/LaunchDaemons",
    local ? path.join(os.homedir(), "Library/LaunchAgents") : "Library/LaunchAgents",
  ];
  const labels = new Set<string>();
  for (const dir of dirs) {
    const names = await execute("ls", ["-1", dir]).catch(() => "");
    for (const file of inventoryLines(names))
      if (/^[a-zA-Z0-9_][\w.-]*\.plist$/.test(file)) labels.add(file.slice(0, -6));
  }
  return [...labels].sort();
}

export async function launchdRows(execute: Runner, local: boolean) {
  const rows: string[] = [];
  for (const label of await launchdLabels(execute, local)) {
    const status = await execute("launchctl", ["list", label]).catch(() => "");
    const value = (key: string) => new RegExp('"' + key + '"\\s*=\\s*(-?\\d+)').exec(status)?.[1] ?? "-";
    rows.push([label, value("PID"), value("LastExitStatus")].join("|"));
  }
  return rows;
}
export function isWsl() {
  return process.platform === "linux" && /microsoft/i.test(os.release());
}

export function isMicrosoftSystemTaskPath(taskPath?: string | null): boolean {
  if (typeof taskPath !== "string") return false;
  const normalized = taskPath.trim().replaceAll("/", "\\");
  return /^\\microsoft(?:\\|$)/i.test(normalized);
}

export async function windowsTaskRows(execute: Runner) {
  const script = [
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "function Stamp($d) { if ($d -and $d.Year -gt 1970) { $d.ToUniversalTime().ToString('o') } }",
    "Get-ScheduledTask | ForEach-Object {",
    "$i = $_ | Get-ScheduledTaskInfo",
    "[ordered]@{name=$_.TaskName; path=$_.TaskPath; state=$_.State.ToString(); lastRunAt=(Stamp $i.LastRunTime); nextRunAt=(Stamp $i.NextRunTime); lastStatus=[string]$i.LastTaskResult} | ConvertTo-Json -Compress",
    "}",
  ].join("\n");
  const output = await execute("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-InputFormat",
    "None",
    "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64"),
  ]);
  return inventoryLines(output).filter((s) => s.startsWith("{"));
}
