import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { FleetUpgradeTargetPlatform } from "../../shared/contracts/upgradeFleet";
import { getAppVersion, resolveRealHome } from "../../shared/serviceUnit";
import { assertIsolatedSshAllowed } from "../ops/io";
import { resolveUserEnvConfig } from "../userEnvConfig";
import { compareSemverLoose } from "./fleetJobStore";

const execFileAsync = promisify(execFile);

export const RELEASE_FEED_REMOTE_DIR = "/data/syn-releases";
export const RELEASE_FEED_DEFAULT_HOST = "";
export const RELEASE_FEED_FALLBACK_HOST = "";

const SAFE_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SAFE_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export const ReleaseArtifactKey = z.enum(["wsl", "winDelta", "macApp"]);
export type ReleaseArtifactKey = z.infer<typeof ReleaseArtifactKey>;

export const ReleaseArtifactEntry = z.object({
  relPath: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i, "SHA-256 必须为 64 位十六进制摘要"),
});
export type ReleaseArtifactEntry = z.infer<typeof ReleaseArtifactEntry>;

export const ReleaseFeedManifest = z.object({
  version: z.string().min(1),
  publishedAt: z.string().min(1),
  notes: z.string().optional(),
  artifacts: z.object({
    wsl: ReleaseArtifactEntry.optional(),
    winDelta: ReleaseArtifactEntry.optional(),
    macApp: ReleaseArtifactEntry.optional(),
  }),
});
export type ReleaseFeedManifest = z.infer<typeof ReleaseFeedManifest>;

export type ReleaseSshExecFn = (
  file: string,
  args: string[],
  options?: { timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export type ReleaseScpDownloadFn = (opts: {
  host: string;
  remotePath: string;
  localTmpPath: string;
  timeoutMs: number;
}) => Promise<void>;

export interface ReleaseFeedOptions {
  dataDir?: string;
  currentVersion?: string;
  localFeedDir?: string;
  host?: string;
  fallbackHost?: string | null;
  remoteDir?: string;
  connectTimeoutSec?: number;
  timeoutMs?: number;
  sshExecImpl?: ReleaseSshExecFn;
  scpDownloadImpl?: ReleaseScpDownloadFn;
  extractArchiveImpl?: (archivePath: string, stagedDir: string, key: ReleaseArtifactKey) => Promise<void>;
}

export interface CheckReleaseFeedResult {
  ok: true;
  source: "local-mirror" | "ssh-direct" | "ssh-tailscale";
  resolvedHost: string;
  primaryError?: string;
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  manifest: ReleaseFeedManifest;
}

export interface StagedArtifactResult {
  key: ReleaseArtifactKey;
  relPath: string;
  localPath: string;
  sizeBytes: number;
  sha256: string;
  status: "cached" | "downloaded";
  skippedDownload: boolean;
  extracted?: boolean;
}

export interface StageReleaseArtifactsOptions extends ReleaseFeedOptions {
  manifest?: ReleaseFeedManifest;
  artifacts?: readonly ReleaseArtifactKey[];
  platforms?: readonly FleetUpgradeTargetPlatform[];
  extractArchives?: boolean;
  requireAllRequested?: boolean;
}

export interface StageReleaseArtifactsResult {
  ok: true;
  source: "local-mirror" | "ssh-direct" | "ssh-tailscale";
  resolvedHost: string;
  version: string;
  stagedDir: string;
  artifacts: Partial<Record<ReleaseArtifactKey, StagedArtifactResult>>;
  missing: ReleaseArtifactKey[];
  warnings: string[];
}

export function resolveDefaultDataDir(): string {
  const envDir = process.env.SYN_V2_DATA_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  return path.join(resolveRealHome(), ".syn-v2");
}

export function resolveStagedVersionDir(dataDir: string, version: string): string {
  const cleanVer = assertSafeVersion(version);
  return path.join(path.resolve(dataDir), "upgrade", "staged", cleanVer);
}

export function assertSafeHost(host: string): string {
  const trimmed = host.trim();
  if (!SAFE_HOST_RE.test(trimmed)) {
    throw new Error(`非法 SSH 主机名: ${host}`);
  }
  return trimmed;
}

export function assertSafeVersion(version: string): string {
  const trimmed = version.trim();
  if (!SAFE_VERSION_RE.test(trimmed)) {
    throw new Error(`非法版本号格式: ${version}`);
  }
  return trimmed;
}

export function assertSafeRemoteDir(remoteDir: string): string {
  const trimmed = remoteDir.trim();
  if (
    !trimmed.startsWith("/") ||
    /[\0\r\n\s'"`$;|&<>()\\]/.test(trimmed) ||
    trimmed.split("/").includes("..")
  ) {
    throw new Error(`非法远端发布目录: ${remoteDir}`);
  }
  return trimmed.replace(/\/+$/, "") || "/";
}

export function assertSafeRelativePath(relPath: string): string {
  if (!relPath || /[\0\r\n]/.test(relPath)) {
    throw new Error(`非法产物相对路径: ${relPath}`);
  }
  const normalized = relPath.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`产物相对路径禁止为绝对路径: ${relPath}`);
  }
  const segments = normalized.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) {
    throw new Error(`产物相对路径禁止包含路径穿越: ${relPath}`);
  }
  if (/[\s'"`$;|&<>()\\]/.test(normalized)) {
    throw new Error(`产物相对路径包含不安全字符: ${relPath}`);
  }
  return normalized;
}

export async function sha256File(filePath: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function resolveLocalFeedDir(opts: ReleaseFeedOptions): string | undefined {
  const configured = resolveUserEnvConfig(opts.dataDir).releaseFeed.localFeedDir;
  const raw = opts.localFeedDir?.trim() || configured?.trim();
  return raw ? path.resolve(raw) : undefined;
}

function buildSshBaseArgs(connectTimeoutSec: number): string[] {
  return [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${connectTimeoutSec}`,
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
  ];
}

function buildScpBaseArgs(connectTimeoutSec: number): string[] {
  return [
    "-B",
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${connectTimeoutSec}`,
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
  ];
}

async function defaultExec(
  file: string,
  args: string[],
  options?: { timeoutMs?: number },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const res = await execFileAsync(file, args, {
      encoding: "utf8",
      timeout: options?.timeoutMs ?? 20_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? ""), exitCode: 0 };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: unknown; stderr?: unknown; message?: string };
    const exitCode = typeof e.code === "number" ? e.code : 1;
    return {
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? e.message ?? err),
      exitCode,
    };
  }
}

async function withHostFallback<T>(
  opts: ReleaseFeedOptions,
  hasInjected: boolean,
  runner: (host: string, isFallback: boolean) => Promise<T>,
): Promise<{ result: T; host: string; isFallback: boolean; primaryError?: string }> {
  const envFeed = resolveUserEnvConfig(opts.dataDir).releaseFeed;
  const rawHost = opts.host?.trim() || envFeed.host?.trim() || RELEASE_FEED_DEFAULT_HOST;
  if (!rawHost) {
    throw new Error("未配置发布源（请在 settings.json 中配置 releaseFeed 或指定 localFeedDir）");
  }
  const primary = assertSafeHost(rawHost);
  const fallbackRaw =
    opts.fallbackHost === undefined
      ? (envFeed.fallbackHost?.trim() || RELEASE_FEED_FALLBACK_HOST)
      : opts.fallbackHost;
  const fallback = fallbackRaw ? assertSafeHost(fallbackRaw) : null;

  assertIsolatedSshAllowed(primary, { hasInjectedRunner: hasInjected });
  try {
    return { result: await runner(primary, false), host: primary, isFallback: false };
  } catch (primaryErr) {
    const primaryMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
    if (!fallback || fallback === primary) {
      throw new Error(`拉取发布源 ${primary} 失败: ${primaryMsg}`);
    }
    assertIsolatedSshAllowed(fallback, { hasInjectedRunner: hasInjected });
    try {
      return {
        result: await runner(fallback, true),
        host: fallback,
        isFallback: true,
        primaryError: primaryMsg,
      };
    } catch (fallbackErr) {
      const fallbackMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
      throw new Error(
        `直连 ${primary} 与 Tailscale 兜底 ${fallback} 均失败: 主路=${primaryMsg}；兜底=${fallbackMsg}`,
      );
    }
  }
}

export async function checkReleaseFeed(opts: ReleaseFeedOptions = {}): Promise<CheckReleaseFeedResult> {
  const currentVersion = opts.currentVersion ?? getAppVersion();
  const localDir = resolveLocalFeedDir(opts);
  if (localDir) {
    const manifestPath = path.join(localDir, "latest.json");
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`本地发布镜像缺少 latest.json: ${manifestPath}`);
    }
    const manifest = ReleaseFeedManifest.parse(JSON.parse(fs.readFileSync(manifestPath, "utf8")));
    assertSafeVersion(manifest.version);
    return {
      ok: true,
      source: "local-mirror",
      resolvedHost: localDir,
      currentVersion,
      latestVersion: manifest.version,
      hasUpdate: compareSemverLoose(manifest.version, currentVersion) > 0,
      manifest,
    };
  }

  const envFeed = resolveUserEnvConfig(opts.dataDir).releaseFeed;
  const remoteDir = assertSafeRemoteDir(opts.remoteDir ?? envFeed.remoteDir ?? RELEASE_FEED_REMOTE_DIR);
  const connectTimeoutSec = opts.connectTimeoutSec ?? 5;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const execFn = opts.sshExecImpl ?? defaultExec;

  const { result: manifest, host: resolvedHost, isFallback, primaryError } = await withHostFallback(
    opts,
    Boolean(opts.sshExecImpl),
    async (host) => {
      const args = [...buildSshBaseArgs(connectTimeoutSec), host, "cat", `${remoteDir}/latest.json`];
      const res = await execFn("ssh", args, { timeoutMs });
      if (res.exitCode !== 0) {
        throw new Error(res.stderr.trim() || `ssh exit ${res.exitCode}`);
      }
      const parsed = ReleaseFeedManifest.parse(JSON.parse(res.stdout));
      assertSafeVersion(parsed.version);
      return parsed;
    },
  );

  return {
    ok: true,
    source: isFallback ? "ssh-tailscale" : "ssh-direct",
    resolvedHost,
    ...(primaryError ? { primaryError } : {}),
    currentVersion,
    latestVersion: manifest.version,
    hasUpdate: compareSemverLoose(manifest.version, currentVersion) > 0,
    manifest,
  };
}

export function artifactKeysForPlatforms(
  platforms?: readonly FleetUpgradeTargetPlatform[],
): ReleaseArtifactKey[] {
  if (!platforms || platforms.length === 0) {
    if (process.platform === "darwin") return ["macApp"];
    if (process.platform === "win32") return ["winDelta"];
    return ["wsl"];
  }
  const keys = new Set<ReleaseArtifactKey>();
  for (const platform of platforms) {
    if (platform === "wsl" || platform === "linux") keys.add("wsl");
    else if (platform === "win32") keys.add("winDelta");
    else if (platform === "darwin") keys.add("macApp");
  }
  return [...keys];
}

function innerArtifactRelPath(version: string, relPath: string): string {
  const safeRel = assertSafeRelativePath(relPath);
  const versionPrefix = `v${version}/`;
  const stripped = safeRel.startsWith(versionPrefix) ? safeRel.slice(versionPrefix.length) : safeRel;
  return assertSafeRelativePath(stripped);
}

async function verifyStagedFile(
  filePath: string,
  expected: ReleaseArtifactEntry,
  key: ReleaseArtifactKey,
): Promise<{ sizeBytes: number; sha256: string }> {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`产物文件不存在或不是常规文件 (${key}): ${filePath}`);
  }
  if (stat.size !== expected.sizeBytes) {
    throw new Error(
      `产物大小校验失败 (${key}): 期望 ${expected.sizeBytes} 字节，实际 ${stat.size} 字节`,
    );
  }
  const actualSha = await sha256File(filePath);
  const expectedSha = expected.sha256.toLowerCase();
  if (actualSha !== expectedSha) {
    throw new Error(`产物 SHA-256 校验失败 (${key}): 期望 ${expectedSha}，实际 ${actualSha}`);
  }
  return { sizeBytes: stat.size, sha256: actualSha };
}

function detectArchiveKind(filePath: string): "gzip" | "zip" | null {
  const lower = filePath.toLowerCase();
  if (!/\.(?:tar\.gz|tgz|zip)$/.test(lower)) return null;
  const fd = fs.openSync(filePath, "r");
  try {
    const header = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, header, 0, 4, 0);
    if (bytesRead >= 2 && header[0] === 0x1f && header[1] === 0x8b && /\.(?:tar\.gz|tgz)$/.test(lower)) {
      return "gzip";
    }
    if (bytesRead >= 4 && header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04 && lower.endsWith(".zip")) {
      return "zip";
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

async function defaultExtractArchive(archivePath: string, stagedDir: string): Promise<boolean> {
  const kind = detectArchiveKind(archivePath);
  if (!kind) return false;
  if (kind === "gzip") {
    await execFileAsync("tar", ["-xzf", archivePath, "-C", stagedDir], { timeout: 60_000 });
    return true;
  }
  if (process.platform === "win32") {
    await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "Expand-Archive", "-Force", "-Path", archivePath, "-DestinationPath", stagedDir],
      { timeout: 60_000 },
    );
    return true;
  }
  if (process.platform === "darwin") {
    await execFileAsync("ditto", ["-xk", archivePath, stagedDir], { timeout: 60_000 });
    return true;
  }
  await execFileAsync("unzip", ["-oq", archivePath, "-d", stagedDir], { timeout: 60_000 });
  return true;
}

export async function stageReleaseArtifacts(
  opts: StageReleaseArtifactsOptions = {},
): Promise<StageReleaseArtifactsResult> {
  const dataDir = path.resolve(opts.dataDir ?? resolveDefaultDataDir());
  const localDir = resolveLocalFeedDir(opts);
  const envFeed = resolveUserEnvConfig(dataDir).releaseFeed;
  const feedInfo = opts.manifest
    ? {
        source: localDir ? ("local-mirror" as const) : ("ssh-direct" as const),
        resolvedHost:
          localDir ??
          assertSafeHost(opts.host?.trim() || envFeed.host?.trim() || RELEASE_FEED_DEFAULT_HOST),
        manifest: ReleaseFeedManifest.parse(opts.manifest),
      }
    : await checkReleaseFeed(opts);

  const manifest = feedInfo.manifest;
  const version = assertSafeVersion(manifest.version);
  const stagedDir = resolveStagedVersionDir(dataDir, version);
  fs.mkdirSync(stagedDir, { recursive: true, mode: 0o700 });

  const requestedKeys = opts.artifacts?.length
    ? [...new Set(opts.artifacts)]
    : artifactKeysForPlatforms(opts.platforms);

  const remoteDir = assertSafeRemoteDir(opts.remoteDir ?? envFeed.remoteDir ?? RELEASE_FEED_REMOTE_DIR);
  const connectTimeoutSec = opts.connectTimeoutSec ?? 5;
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const execFn = opts.sshExecImpl ?? defaultExec;
  const scpFn: ReleaseScpDownloadFn =
    opts.scpDownloadImpl ??
    (async ({ host, remotePath, localTmpPath, timeoutMs: scpTimeout }) => {
      const args = [...buildScpBaseArgs(connectTimeoutSec), `${host}:${remotePath}`, localTmpPath];
      const res = await execFn("scp", args, { timeoutMs: scpTimeout });
      if (res.exitCode !== 0) {
        throw new Error(res.stderr.trim() || `scp exit ${res.exitCode}`);
      }
    });

  const results: Partial<Record<ReleaseArtifactKey, StagedArtifactResult>> = {};
  const missing: ReleaseArtifactKey[] = [];
  const warnings: string[] = [];
  let source = feedInfo.source;
  let resolvedHost = feedInfo.resolvedHost;

  for (const key of requestedKeys) {
    const entry = manifest.artifacts[key];
    if (!entry) {
      missing.push(key);
      warnings.push(`发布清单 v${version} 缺少 ${key} 产物`);
      continue;
    }

    const safeRel = assertSafeRelativePath(entry.relPath);
    const innerRel = innerArtifactRelPath(version, safeRel);
    const destPath = path.resolve(stagedDir, innerRel);
    const relCheck = path.relative(stagedDir, destPath);
    if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      throw new Error(`产物目标路径越界: ${entry.relPath}`);
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });

    let existingValid: { sizeBytes: number; sha256: string } | null = null;
    if (fs.existsSync(destPath)) {
      try {
        existingValid = await verifyStagedFile(destPath, entry, key);
      } catch {
        // Stale or corrupted cached file will be replaced atomically below.
        existingValid = null;
      }
    }

    if (existingValid) {
      let extracted = false;
      if (opts.extractArchives) {
        if (opts.extractArchiveImpl) {
          await opts.extractArchiveImpl(destPath, stagedDir, key);
          extracted = true;
        } else {
          extracted = await defaultExtractArchive(destPath, stagedDir);
        }
      }
      results[key] = {
        key,
        relPath: safeRel,
        localPath: destPath,
        sizeBytes: existingValid.sizeBytes,
        sha256: existingValid.sha256,
        status: "cached",
        skippedDownload: true,
        ...(extracted ? { extracted: true } : {}),
      };
      continue;
    }

    const tmpPath = path.join(path.dirname(destPath), `.${path.basename(destPath)}.tmp.${process.pid}.${randomUUID()}`);
    try {
      if (localDir) {
        const srcPath = path.resolve(localDir, safeRel);
        const srcRel = path.relative(localDir, srcPath);
        if (!srcRel || srcRel.startsWith("..") || path.isAbsolute(srcRel)) {
          throw new Error(`本地镜像产物路径越界: ${entry.relPath}`);
        }
        if (!fs.existsSync(srcPath)) {
          throw new Error(`本地镜像缺少产物文件: ${srcPath}`);
        }
        const realLocal = fs.realpathSync(localDir);
        const realSrc = fs.realpathSync(srcPath);
        const realRel = path.relative(realLocal, realSrc);
        if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
          throw new Error(`禁止通过符号链接越界读取本地镜像文件: ${entry.relPath}`);
        }
        await fs.promises.copyFile(realSrc, tmpPath);
      } else {
        const remotePath = `${remoteDir}/${safeRel}`;
        const hasInjected = Boolean(opts.scpDownloadImpl || opts.sshExecImpl);
        const preferredOpts: ReleaseFeedOptions =
          feedInfo.source === "ssh-tailscale"
            ? { ...opts, host: feedInfo.resolvedHost, fallbackHost: null }
            : opts;
        const transfer = await withHostFallback(preferredOpts, hasInjected, async (host) => {
          fs.rmSync(tmpPath, { force: true });
          await scpFn({ host, remotePath, localTmpPath: tmpPath, timeoutMs });
        });
        source = transfer.isFallback ? "ssh-tailscale" : feedInfo.source;
        resolvedHost = transfer.host;
      }

      const verified = await verifyStagedFile(tmpPath, entry, key);
      await fs.promises.rename(tmpPath, destPath);
      let extracted = false;
      if (opts.extractArchives) {
        if (opts.extractArchiveImpl) {
          await opts.extractArchiveImpl(destPath, stagedDir, key);
          extracted = true;
        } else {
          extracted = await defaultExtractArchive(destPath, stagedDir);
        }
      }
      results[key] = {
        key,
        relPath: safeRel,
        localPath: destPath,
        sizeBytes: verified.sizeBytes,
        sha256: verified.sha256,
        status: "downloaded",
        skippedDownload: false,
        ...(extracted ? { extracted: true } : {}),
      };
    } finally {
      fs.rmSync(tmpPath, { force: true });
    }
  }

  if (opts.requireAllRequested && missing.length > 0) {
    throw new Error(`发布源 v${version} 缺少必需产物: ${missing.join(", ")}`);
  }

  return {
    ok: true,
    source,
    resolvedHost,
    version,
    stagedDir,
    artifacts: results,
    missing,
    warnings,
  };
}
