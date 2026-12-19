import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { createEnvProxyFetch } from "../../infra/envProxyFetch";
import {
  LENNY_VENDOR_SAFE_NOTE,
  compareAgentVersions,
  type ManagedAgentId,
  type ManagedAgentMetadata,
} from "../../shared/contracts/agentUpdates";
import { findExecutable } from "../processHelpers";

const execFileAsync = promisify(execFile);

export const AGY_WRAPPER_FINGERPRINT = "# lenny-agy-cli-launcher";
export const DEFAULT_TIMEOUT_MS = 12_000;
export const NETWORK_TIMEOUT_MS = 10_000;
export const UPGRADE_COMMAND_TIMEOUT_MS = 300_000;
export const DOWNLOAD_TIMEOUT_MS = 300_000;
export const DEFAULT_AGY_RELEASE_URL =
  "https://raw.githubusercontent.com/google-antigravity/antigravity-cli/refs/heads/main/CHANGELOG.md";
export const DEFAULT_DEVIN_RELEASE_URL = "https://static.devin.ai/cli/current/manifest.json";
export const DEFAULT_OPENCODE_RELEASE_URL = "https://api.github.com/repos/anomalyco/opencode/releases/latest";

export interface ExecCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  timedOut?: boolean;
}

export type ExecImpl = (
  cmd: string,
  args: string[],
  opts?: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number; platform?: NodeJS.Platform },
) => Promise<ExecCommandResult>;

export interface RemoteReleaseInfo {
  latestVersion: string | null;
  downloadUrl?: string;
  error?: string;
}

export interface BinaryDetection {
  installed: boolean;
  binaryPath?: string;
  wrapperPath?: string;
  packageJsonPath?: string;
  targetScriptPath?: string;
  isStandalone?: boolean;
  isLennyVendorManaged?: boolean;
  wrapperSafeNote?: string;
}

export interface BinaryBackup {
  backupPath?: string;
  symlinkTarget?: string;
  targetPath?: string;
  mode?: number;
  createdByAttempt?: boolean;
}

export interface AgentCatalogDeps {
  homeDir?: string;
  lennyDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execImpl?: ExecImpl;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  upgradeTimeoutMs?: number;
  releaseUrls?: Partial<Record<ManagedAgentId, string>>;
  agyUpgradeImpl?: (opts: {
    binaryPath: string;
    wrapperPath: string;
    targetVersion: string | null;
    latestInfo?: RemoteReleaseInfo;
  }) => Promise<void>;
}

const UNSAFE_WINDOWS_CMD_CHARS_RE = /[\0\r\n&|<>^%]/;

function quoteWindowsCmdToken(token: string): string {
  const escaped = token.replaceAll('"', '""');
  return `"${escaped}"`;
}

/**
 * Resolve Windows `.cmd`/`.bat`/bare `npm` invocations through `cmd.exe /d /s /c`
 * so Node 24's `execFile` never fails with `EINVAL`, while leaving `.exe` and POSIX calls direct.
 */
export function resolveWindowsExecInvocation(
  cmd: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: string[]; windowsVerbatimArguments: boolean } {
  if (platform !== "win32") {
    return { file: cmd, args, windowsVerbatimArguments: false };
  }
  const lower = cmd.trim().toLowerCase();
  const needsCmdShell = lower === "npm" || lower.endsWith(".cmd") || lower.endsWith(".bat");
  if (!needsCmdShell) {
    return { file: cmd, args, windowsVerbatimArguments: false };
  }
  const effectiveCmd = lower === "npm" ? "npm.cmd" : cmd;
  for (const token of [effectiveCmd, ...args]) {
    if (UNSAFE_WINDOWS_CMD_CHARS_RE.test(token)) {
      throw new Error(`Windows 批处理命令参数包含非法控制字符: ${token}`);
    }
  }
  const commandLine = [effectiveCmd, ...args].map(quoteWindowsCmdToken).join(" ");
  const comSpec = env.ComSpec?.trim() || env.COMSPEC?.trim() || "cmd.exe";
  return {
    file: comSpec,
    args: ["/d", "/s", "/c", `"${commandLine}"`],
    windowsVerbatimArguments: true,
  };
}

/** Default command executor with bounded timeout, Windows `.cmd` support, and lossless signal/timeout error reporting. */
export async function defaultExecImpl(
  cmd: string,
  args: string[],
  opts?: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number; platform?: NodeJS.Platform },
): Promise<ExecCommandResult> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const env = opts?.env ?? process.env;
  const platform = opts?.platform ?? process.platform;
  try {
    const invocation = resolveWindowsExecInvocation(cmd, args, platform, env);
    const { stdout, stderr } = await execFileAsync(invocation.file, invocation.args, {
      encoding: "utf8",
      env,
      cwd: opts?.cwd,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    return { stdout: stdout ?? "", stderr: stderr ?? "", exitCode: 0 };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: number | string | null;
      killed?: boolean;
      signal?: NodeJS.Signals | null;
    };
    const rawStderr = typeof e.stderr === "string" ? e.stderr.trim() : "";
    const killed = Boolean(e.killed);
    const signal = e.signal ?? null;
    const timedOut = killed && (signal === "SIGTERM" || signal === "SIGKILL" || signal === null);
    let stderrText = rawStderr;
    if (killed || signal) {
      const diag = timedOut
        ? `命令执行超时被终止 (killed=true, signal=${signal ?? "SIGTERM"}, timeout=${timeoutMs}ms)`
        : `命令被信号终止 (signal=${signal ?? "unknown"})`;
      stderrText = rawStderr ? `${diag}: ${rawStderr}` : diag;
    } else if (!stderrText) {
      stderrText = (e.message || String(err)).trim();
    }
    return {
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: stderrText,
      exitCode: typeof e.code === "number" ? e.code : 1,
      ...(killed ? { killed } : {}),
      ...(signal ? { signal } : {}),
      ...(timedOut ? { timedOut } : {}),
    };
  }
}

/** Extract a semver-like version token from generic version output. */
export function extractVersionString(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  const semverMatch = text.match(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
  if (semverMatch?.[1]) return semverMatch[1];
  const shortMatch = text.match(/\bv?(\d+\.\d+)\b/);
  return shortMatch?.[1] ?? null;
}

/** Extract the latest release version from the first `## vX.Y.Z` heading in a CHANGELOG.md. */
export function extractChangelogLatestVersion(raw: string): string | null {
  const match = raw.match(/^\s*##\s+\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/m);
  return match?.[1] ?? null;
}

/**
 * Parse `hermes update --check` output without falling back to dependency versions
 * such as `Python: 3.14.9` or `OpenAI SDK: 2.54.0`.
 */
export function extractLatestVersionFromCheck(raw: string, currentVersion?: string | null): string | null {
  if (/\bup\s+to\s+date\b/i.test(raw)) {
    if (currentVersion && currentVersion.trim()) return currentVersion.trim();
    const inParens = raw.match(/release\s*\((?:stable\s+)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i);
    return inParens?.[1] ?? null;
  }
  const releaseMatch = raw.match(/release\s*\((?:stable\s+)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i);
  if (releaseMatch?.[1]) return releaseMatch[1];

  const latestMatch = raw.match(/\blatest[^0-9\n\r]*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i);
  if (latestMatch?.[1]) return latestMatch[1];

  const arrowMatch = raw.match(/(?:update\s+to|->|→)[^0-9\n\r]*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i);
  if (arrowMatch?.[1]) return arrowMatch[1];

  const availableMatch = raw.match(/\b(?:available|new\s+(?:version|release)|remote)[^0-9\n\r]*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i);
  return availableMatch?.[1] ?? null;
}

export function sha256Text(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** Stream-hash a potentially large (>300MB) binary file without blocking the event loop or buffering in RAM. */
export async function sha256File(filePath: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export function resolveEnvPathDirs(env: NodeJS.ProcessEnv): string[] {
  return (env.PATH ?? "").split(path.delimiter).filter(Boolean);
}

export function findInCandidates(names: string[], dirs: string[]): string | undefined {
  const candidates = dirs.flatMap((d) => names.map((n) => path.join(d, n)));
  return findExecutable(candidates);
}

export function readPackageJsonVersion(pkgPath: string): string | null {
  try {
    if (!fs.existsSync(pkgPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : null;
  } catch (err) {
    console.warn(`[agentUpdateHelpers] 读取 package.json 失败 (${pkgPath}):`, err);
    return null;
  }
}

export function parseWrapperTarget(wrapperPath: string): { targetScriptPath?: string; packageJsonPath?: string } {
  try {
    if (!fs.existsSync(wrapperPath)) return {};
    const st = fs.statSync(wrapperPath);
    if (!st.isFile() || st.size > 65_536) return {};
    const body = fs.readFileSync(wrapperPath, "utf8");
    const m = body.match(/([^\s"']+?\.(?:mjs|cjs|js))\b/);
    if (!m?.[1]) return {};
    const targetScriptPath = m[1];
    const pkgDir = targetScriptPath.replace(/[/\\]dist[/\\].+$/, "");
    const pkgPath = path.join(pkgDir, "package.json");
    return {
      targetScriptPath,
      ...(fs.existsSync(pkgPath) ? { packageJsonPath: pkgPath } : {}),
    };
  } catch (err) {
    console.warn(`[agentUpdateHelpers] 解析包装脚本失败 (${wrapperPath}):`, err);
    return {};
  }
}

export function findLatestVendorPackage(
  vendorRoot: string,
  pkgSubPath: string,
): { versionDir: string; packageJsonPath: string; entryPath?: string } | undefined {
  if (!fs.existsSync(vendorRoot)) return undefined;
  const dirs = fs
    .readdirSync(vendorRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort((a, b) => compareAgentVersions(a, b));
  const latest = dirs.at(-1);
  if (!latest) return undefined;
  const pkgJson = path.join(vendorRoot, latest, "node_modules", pkgSubPath, "package.json");
  if (!fs.existsSync(pkgJson)) return undefined;
  const distIndex = path.join(vendorRoot, latest, "node_modules", pkgSubPath, "dist", "index.js");
  return {
    versionDir: path.join(vendorRoot, latest),
    packageJsonPath: pkgJson,
    ...(fs.existsSync(distIndex) ? { entryPath: distIndex } : {}),
  };
}

function collectCandidatePaths(binaryPath?: string): string[] {
  if (!binaryPath) return [];
  const candidates = [binaryPath];
  try {
    const st = fs.lstatSync(binaryPath);
    if (st.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(binaryPath);
      candidates.push(linkTarget, path.resolve(path.dirname(binaryPath), linkTarget));
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      console.warn(`[agentUpdateHelpers] 读取路径链接信息失败 (${binaryPath}):`, err);
    }
  }
  try {
    candidates.push(fs.realpathSync(binaryPath));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      console.warn(`[agentUpdateHelpers] 解析真实路径失败 (${binaryPath}):`, err);
    }
  }
  return candidates;
}

/** Detect standalone official installer layouts for `claude` and `codex`. */
export function detectStandaloneInstaller(id: ManagedAgentId, binaryPath?: string): boolean {
  if (id !== "claude" && id !== "codex") return false;
  const normalized = collectCandidatePaths(binaryPath).map((p) => p.replace(/\\/g, "/").toLowerCase());
  if (id === "claude") {
    return normalized.some((p) => p.includes("/.local/share/claude/versions/") || p.includes("/claude/versions/"));
  }
  return normalized.some((p) => p.includes("/.codex/packages/standalone/") || p.includes("/codex/packages/standalone/"));
}

/** Detect whether `pi` / `codex-acp` / `pi-acp` is managed inside Lenny's vendor slot. */
export function isLennyVendorManagedBinary(
  id: ManagedAgentId,
  detection: Pick<BinaryDetection, "binaryPath" | "targetScriptPath" | "packageJsonPath">,
  lennyDir: string,
): boolean {
  if (id !== "pi" && id !== "codex-acp" && id !== "pi-acp") return false;
  const vendorNorm = path.join(lennyDir, "vendor").replace(/\\/g, "/").toLowerCase();
  const hasVendorMarker = (raw?: string): boolean => {
    if (!raw) return false;
    const norm = raw.replace(/\\/g, "/").toLowerCase();
    return norm.includes("/lenny/vendor/") || norm.includes(`${vendorNorm}/`) || norm.endsWith(vendorNorm);
  };

  if (
    hasVendorMarker(detection.targetScriptPath) ||
    hasVendorMarker(detection.packageJsonPath) ||
    collectCandidatePaths(detection.binaryPath).some((p) => hasVendorMarker(p))
  ) {
    return true;
  }

  if (detection.binaryPath) {
    try {
      const st = fs.statSync(detection.binaryPath);
      if (st.isFile() && st.size <= 65_536) {
        const content = fs.readFileSync(detection.binaryPath, "utf8");
        if (hasVendorMarker(content)) return true;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        console.warn(`[agentUpdateHelpers] 检测 Lenny vendor 包装脚本失败 (${detection.binaryPath}):`, err);
      }
    }
  }
  return false;
}

export function getLennyVendorSafeNote(isManaged: boolean): string | undefined {
  return isManaged ? LENNY_VENDOR_SAFE_NOTE : undefined;
}

function isHtmlDocument(text: string): boolean {
  const head = text.replace(/^\uFEFF/, "").trimStart().slice(0, 64).toLowerCase();
  return (
    head.startsWith("<!doctype") ||
    head.startsWith("<html") ||
    head.startsWith("<head") ||
    head.startsWith("<body")
  );
}

/** Query npm registry `latest` dist-tag metadata for a package. */
export async function fetchNpmLatest(pkgName: string, fetchImpl: typeof fetch): Promise<RemoteReleaseInfo> {
  const url = `https://registry.npmjs.org/${encodeURIComponent(pkgName)}/latest`;
  try {
    const res = await fetchImpl(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    });
    if (!res.ok) {
      return { latestVersion: null, error: `npm 查询失败 (HTTP ${res.status})` };
    }
    const data = (await res.json()) as { version?: unknown; dist?: { tarball?: unknown } };
    const latest = typeof data.version === "string" ? extractVersionString(data.version) : null;
    if (!latest) return { latestVersion: null, error: "npm 返回缺少有效版本号" };
    return {
      latestVersion: latest,
      ...(typeof data.dist?.tarball === "string" ? { downloadUrl: data.dist.tarball } : {}),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { latestVersion: null, error: `联网查询 ${pkgName} 失败: ${msg}` };
  }
}

/**
 * Fetch remote release version from JSON manifest or CHANGELOG.md, strictly rejecting
 * `text/html` or HTML document bodies to avoid false positives from 301/404 doc pages.
 */
export async function fetchJsonReleaseLatest(
  label: string,
  url: string,
  fetchImpl: typeof fetch,
): Promise<RemoteReleaseInfo> {
  try {
    const res = await fetchImpl(url, {
      headers: { Accept: "application/json, text/plain, text/markdown" },
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    });
    if (!res.ok) {
      return { latestVersion: null, error: `${label} 官方检测返回 HTTP ${res.status}（保留本地版本）` };
    }
    const contentType = (res.headers?.get?.("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/html") || contentType.includes("application/xhtml")) {
      return { latestVersion: null, error: `${label} 官方检测返回 HTML 页面 (${contentType})，已拒绝解析版本号` };
    }
    const text = await res.text();
    if (isHtmlDocument(text)) {
      return { latestVersion: null, error: `${label} 官方检测返回 HTML 内容，已拒绝解析版本号` };
    }
    try {
      const json = JSON.parse(text) as {
        version?: unknown;
        tag_name?: unknown;
        latest?: unknown;
        downloadUrl?: unknown;
        url?: unknown;
      };
      const raw = json.version ?? json.tag_name ?? json.latest;
      const latest = typeof raw === "string" ? extractVersionString(raw) : null;
      const downloadUrl =
        typeof json.downloadUrl === "string" ? json.downloadUrl : typeof json.url === "string" ? json.url : undefined;
      return latest
        ? { latestVersion: latest, ...(downloadUrl ? { downloadUrl } : {}) }
        : { latestVersion: null, error: `${label} 远端响应未包含有效版本号` };
    } catch {
      const changelogVer = extractChangelogLatestVersion(text);
      if (changelogVer) return { latestVersion: changelogVer };
      if (url.toLowerCase().endsWith(".md") || /^\s*#{1,6}\s+/m.test(text)) {
        return { latestVersion: null, error: `${label} CHANGELOG 未包含有效版本标题` };
      }
      const latest = extractVersionString(text);
      return latest
        ? { latestVersion: latest }
        : { latestVersion: null, error: `${label} 远端版本格式不可解析` };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { latestVersion: null, error: `${label} 联网检测失败: ${msg}` };
  }
}

async function allocateBackupPath(filePath: string, suffix: string): Promise<string> {
  const preferred = `${filePath}.bak-${suffix || "unknown"}`;
  try {
    await fs.promises.lstat(preferred);
    // Preserve any pre-existing user/legacy .bak file untouched by using a unique per-attempt temp path.
    return `${preferred}.syn-tmp-${randomUUID().slice(0, 8)}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return preferred;
    throw err;
  }
}

/** Asynchronously back up a file or symlink (including resolved target content and mode) without blocking the event loop. */
export async function createBackupRecord(filePath: string, suffix: string): Promise<BinaryBackup | undefined> {
  let createdPath: string | undefined;
  try {
    const st = await fs.promises.lstat(filePath);
    if (!st.isFile() && !st.isSymbolicLink()) return undefined;
    const backupPath = await allocateBackupPath(filePath, suffix);

    if (st.isSymbolicLink()) {
      const symlinkTarget = await fs.promises.readlink(filePath);
      const realTarget = await fs.promises.realpath(filePath);
      const targetStat = await fs.promises.stat(realTarget);
      if (!targetStat.isFile()) return undefined;
      const mode = targetStat.mode & 0o777;
      await fs.promises.copyFile(realTarget, backupPath, fs.constants.COPYFILE_EXCL);
      createdPath = backupPath;
      await fs.promises.chmod(backupPath, mode);
      return {
        symlinkTarget,
        backupPath,
        targetPath: realTarget,
        mode,
        createdByAttempt: true,
      };
    }

    const mode = st.mode & 0o777;
    await fs.promises.copyFile(filePath, backupPath, fs.constants.COPYFILE_EXCL);
    createdPath = backupPath;
    await fs.promises.chmod(backupPath, mode);
    return { backupPath, mode, createdByAttempt: true };
  } catch (err) {
    if (createdPath) {
      await fs.promises.rm(createdPath, { force: true }).catch((rmErr) => {
        console.warn(`[agentUpdateHelpers] 清理未完成备份文件失败 (${createdPath}):`, rmErr);
      });
    }
    console.warn(`[agentUpdateHelpers] 创建备份失败 (${filePath}):`, err);
    return undefined;
  }
}

/** Verify that a backup record holds an actual readable backup copy on disk. */
export function hasValidBackupRecord(backup?: BinaryBackup): boolean {
  if (!backup?.backupPath) return false;
  try {
    return fs.statSync(backup.backupPath).isFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[agentUpdateHelpers] 校验备份文件失败 (${backup.backupPath}):`, err);
    }
    return false;
  }
}

export interface BinaryFingerprint {
  isSymlink: boolean;
  symlinkTarget?: string;
  sha256?: string;
}

/** Capture symlink target and streaming SHA-256 before an upgrade attempt so in-place overwrites can be detected. */
export async function captureBinaryFingerprint(filePath: string): Promise<BinaryFingerprint | undefined> {
  try {
    const st = await fs.promises.lstat(filePath);
    if (st.isSymbolicLink()) {
      const symlinkTarget = await fs.promises.readlink(filePath);
      const sha256 = await sha256File(filePath);
      return { isSymlink: true, symlinkTarget, sha256 };
    }
    if (st.isFile()) {
      const sha256 = await sha256File(filePath);
      return { isSymlink: false, sha256 };
    }
    return undefined;
  } catch (err) {
    console.warn(`[agentUpdateHelpers] 读取升级前二进制指纹失败 (${filePath}):`, err);
    return undefined;
  }
}

/** Return true when the target binary or symlink changed compared to its pre-upgrade fingerprint. */
export async function hasBinaryChanged(filePath: string, before?: BinaryFingerprint): Promise<boolean> {
  if (!before) return true;
  try {
    const st = await fs.promises.lstat(filePath);
    if (st.isSymbolicLink() !== before.isSymlink) return true;
    if (st.isSymbolicLink()) {
      const currentTarget = await fs.promises.readlink(filePath);
      if (currentTarget !== before.symlinkTarget) return true;
    }
    const currentHash = await sha256File(filePath);
    return currentHash !== before.sha256;
  } catch (err) {
    console.warn(`[agentUpdateHelpers] 对比升级后二进制指纹失败 (${filePath}):`, err);
    return true;
  }
}

/** Asynchronously restore a backed-up file or symlink (restoring target file content/mode and symlink). */
export async function restoreBackupRecord(binaryPath: string, backup?: BinaryBackup): Promise<boolean> {
  if (!backup) return false;
  let tmpToClean: string | undefined;
  try {
    if (backup.symlinkTarget) {
      if (backup.backupPath) {
        try {
          await fs.promises.stat(backup.backupPath);
        } catch (statErr) {
          console.warn(`[agentUpdateHelpers] 还原备份前未找到副本 (${backup.backupPath}):`, statErr);
          return false;
        }
        const resolvedTarget = backup.targetPath ?? path.resolve(path.dirname(binaryPath), backup.symlinkTarget);
        const mode = backup.mode ?? ((await fs.promises.stat(backup.backupPath)).mode & 0o777);
        await fs.promises.mkdir(path.dirname(resolvedTarget), { recursive: true });
        const tmpTarget = `${resolvedTarget}.restore-${Date.now()}-${randomUUID().slice(0, 6)}`;
        tmpToClean = tmpTarget;
        await fs.promises.copyFile(backup.backupPath, tmpTarget);
        await fs.promises.chmod(tmpTarget, mode);
        await fs.promises.rename(tmpTarget, resolvedTarget);
        tmpToClean = undefined;
      }
      try {
        await fs.promises.lstat(binaryPath);
        await fs.promises.unlink(binaryPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      await fs.promises.symlink(backup.symlinkTarget, binaryPath);
      return true;
    }

    if (!backup.backupPath) return false;
    let backupStat: fs.Stats;
    try {
      backupStat = await fs.promises.stat(backup.backupPath);
    } catch (statErr) {
      console.warn(`[agentUpdateHelpers] 还原备份前未找到文件 (${backup.backupPath}):`, statErr);
      return false;
    }
    const mode = backup.mode ?? (backupStat.mode & 0o777);
    const tmp = `${binaryPath}.restore-${Date.now()}-${randomUUID().slice(0, 6)}`;
    tmpToClean = tmp;
    await fs.promises.copyFile(backup.backupPath, tmp);
    await fs.promises.chmod(tmp, mode);
    await fs.promises.rename(tmp, binaryPath);
    tmpToClean = undefined;
    return true;
  } catch (err) {
    console.warn(`[agentUpdateHelpers] 还原备份失败 (${binaryPath}):`, err);
    return false;
  } finally {
    if (tmpToClean) {
      await fs.promises.rm(tmpToClean, { force: true }).catch((rmErr) => {
        console.warn(`[agentUpdateHelpers] 清理还原临时文件失败 (${tmpToClean}):`, rmErr);
      });
    }
  }
}

/** Remove ONLY the temporary `.bak` created during this upgrade attempt; never touch pre-existing user files. */
export async function cleanupBackupRecord(backup?: BinaryBackup): Promise<boolean> {
  if (!backup?.backupPath || !backup.createdByAttempt) return false;
  try {
    await fs.promises.rm(backup.backupPath, { force: true });
    return true;
  } catch (err) {
    console.warn(`[agentUpdateHelpers] 清理本次升级临时备份失败 (${backup.backupPath}):`, err);
    return false;
  }
}

/** Detect the installed local version of an agent binary or package. */
export async function detectLocalVersion(
  meta: ManagedAgentMetadata,
  detection: BinaryDetection,
  deps: AgentCatalogDeps,
): Promise<string | null> {
  if (!detection.installed) return null;
  if ((meta.id === "codex-acp" || meta.id === "pi-acp") && detection.packageJsonPath) {
    const pkgVer = readPackageJsonVersion(detection.packageJsonPath);
    if (pkgVer) return pkgVer;
  }
  if (!detection.binaryPath) {
    return detection.packageJsonPath ? readPackageJsonVersion(detection.packageJsonPath) : null;
  }
  const execImpl = deps.execImpl ?? defaultExecImpl;
  const res = await execImpl(detection.binaryPath, ["--version"], {
    env: deps.env,
    timeoutMs: 5_000,
    platform: deps.platform,
  });
  const combined = `${res.stdout}\n${res.stderr}`;
  const ver = res.exitCode === 0 ? extractVersionString(combined) : null;
  if (ver) return ver;
  return detection.packageJsonPath ? readPackageJsonVersion(detection.packageJsonPath) : null;
}

/** Query remote official release version for an agent using its authoritative source. */
export async function fetchRemoteLatest(
  meta: ManagedAgentMetadata,
  detection: BinaryDetection,
  deps: AgentCatalogDeps,
  currentVersion: string | null,
): Promise<RemoteReleaseInfo> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? createEnvProxyFetch(env);

  if (meta.npmPackage) {
    return fetchNpmLatest(meta.npmPackage, fetchImpl);
  }
  if (meta.id === "omp") {
    const url = deps.releaseUrls?.omp ?? env.SYN_OMP_RELEASE_URL?.trim() ?? "https://api.github.com/repos/can1357/oh-my-pi/releases/latest";
    return fetchJsonReleaseLatest("OMP", url, fetchImpl);
  }
  if (meta.id === "opencode") {
    const url = deps.releaseUrls?.opencode ?? env.SYN_OPENCODE_RELEASE_URL?.trim() ?? DEFAULT_OPENCODE_RELEASE_URL;
    return fetchJsonReleaseLatest("OpenCode", url, fetchImpl);
  }
  if (meta.id === "agy") {
    const url = deps.releaseUrls?.agy ?? env.SYN_AGY_RELEASE_URL?.trim() ?? DEFAULT_AGY_RELEASE_URL;
    return fetchJsonReleaseLatest("AGY", url, fetchImpl);
  }
  if (meta.id === "devin") {
    const url = deps.releaseUrls?.devin ?? env.SYN_DEVIN_RELEASE_URL?.trim() ?? DEFAULT_DEVIN_RELEASE_URL;
    return fetchJsonReleaseLatest("Devin", url, fetchImpl);
  }
  return { latestVersion: null, error: "未配置远端版本源" };
}

/** Run post-upgrade version & minimal ACP/CLI smoke checks. */
export async function runSmokeCheck(
  meta: ManagedAgentMetadata,
  detection: BinaryDetection,
  deps: AgentCatalogDeps,
): Promise<{ ok: boolean; detail: string }> {
  const execImpl = deps.execImpl ?? defaultExecImpl;
  const bin = detection.binaryPath;
  if (!bin) return { ok: false, detail: "未找到可执行文件" };

  if (meta.id === "pi-acp" && detection.targetScriptPath && fs.existsSync(detection.targetScriptPath)) {
    const nodeCmd = findExecutable(["node"]) ?? process.execPath;
    const syntax = await execImpl(nodeCmd, ["--check", detection.targetScriptPath], { env: deps.env, timeoutMs: 5_000 });
    return syntax.exitCode === 0
      ? { ok: true, detail: "pi-acp 语法与入口冒烟通过" }
      : { ok: false, detail: `pi-acp 冒烟失败: ${syntax.stderr || syntax.stdout}` };
  }

  const verRes = await execImpl(bin, ["--version"], { env: deps.env, timeoutMs: 5_000, platform: deps.platform });
  if (verRes.exitCode !== 0 || !extractVersionString(`${verRes.stdout}\n${verRes.stderr}`)) {
    return {
      ok: false,
      detail: `--version 冒烟失败: ${(verRes.stderr || verRes.stdout || `exit ${verRes.exitCode}`).trim()}`,
    };
  }

  const acpCheckArgs: Partial<Record<ManagedAgentId, string[]>> = {
    agy: ["acp", "--help"],
    devin: ["acp", "--help"],
    opencode: ["acp", "--help"],
    omp: ["acp", "--help"],
    codex: ["--help"],
    pi: ["--help"],
  };
  const extraArgs = acpCheckArgs[meta.id];
  if (extraArgs) {
    const extraRes = await execImpl(bin, extraArgs, { env: deps.env, timeoutMs: 8_000, platform: deps.platform });
    if (extraRes.exitCode !== 0) {
      return {
        ok: false,
        detail: `${extraArgs.join(" ")} 冒烟失败: ${(extraRes.stderr || extraRes.stdout || `exit ${extraRes.exitCode}`).trim()}`,
      };
    }
  }
  return { ok: true, detail: "版本与最小 ACP/CLI 冒烟自检通过" };
}
