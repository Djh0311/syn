import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  KbSyncPublishResult,
  KbSyncStatus,
  type KbSyncPrimaryStatus,
  type KbSyncState,
  type KbWriteMode,
} from "../../shared/protocol";
import { redactSecrets } from "../../shared/redaction";
import {
  defaultDataDir,
  getFatalKbSettingsIssue,
  loadRuntimeSettings,
  resolveKbWriteMode,
  type SettingsLoadIssue,
} from "../config";
import { isDefaultLocalKbPath, resolveConfiguredOrDefaultKbDir } from "./defaultKbBootstrap";

const MAX_STATUS_FILE_BYTES = 64 * 1024;
const LOCK_POLL_MS = 100;
const LOCK_MAX_WAIT_MS = 15_000;
const STATUS_CACHE_MS = 10_000;

const syncScriptFileSchema = z
  .object({
    state: z.string(),
    detail: z.string().optional(),
    local_head: z.string().optional(),
    remote_head: z.string().optional(),
    working_tree_changes: z.number().optional(),
    checked_at: z.string().optional(),
  })
  .loose();

const historySyncEntrySchema = z.object({
  kbSync: KbSyncPublishResult.optional(),
});

const activeProcessLocks = new Set<string>();
const statusCache = new Map<string, { checkedAtMs: number; value: KbSyncStatus }>();
const statusInflight = new Map<string, Promise<KbSyncStatus>>();
const statusPlaceholders = new Map<string, KbSyncStatus>();

export interface KbPrimaryStatusProjectionInput {
  primary: KbSyncPrimaryStatus;
  healthy: boolean;
  stateOverride?: KbSyncState;
  summary: string;
  actionHint: string | null;
}

const primaryStatusProviders = new Map<string, () => KbPrimaryStatusProjectionInput | null>();

export function registerKbPrimaryStatusProvider(
  kbDir: string,
  provider: (() => KbPrimaryStatusProjectionInput | null) | null,
): void {
  let key: string;
  try {
    key = fs.realpathSync(kbDir);
  } catch {
    key = path.resolve(kbDir);
  }
  if (provider) {
    primaryStatusProviders.set(key, provider);
  } else {
    primaryStatusProviders.delete(key);
  }
}

function getRegisteredPrimaryProjection(kbDir: string): KbPrimaryStatusProjectionInput | null {
  let key: string;
  try {
    key = fs.realpathSync(kbDir);
  } catch {
    key = path.resolve(kbDir);
  }
  return primaryStatusProviders.get(key)?.() ?? null;
}

export interface KbGitRepoInfo {
  repoRoot: string;
  gitDir: string;
  gitCommonDir: string;
  prefix: string;
}

export type GitResult =
  | { ok: true; stdout: string; stderr: string }
  | { ok: false; stdout: string; stderr: string; code: number | null; timedOut: boolean };

function sanitizedGitEnv(envOverrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith("GIT_") ||
        key === "GIT_SSH_COMMAND" ||
        key === "GIT_CONFIG_GLOBAL" ||
        key === "GIT_CONFIG_SYSTEM" ||
        key === "GIT_CONFIG_NOSYSTEM",
    ),
  );
  return {
    ...base,
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: base.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes -o ConnectTimeout=8",
    ...envOverrides,
  };
}

export function runGit(
  cwd: string,
  args: string[],
  options: {
    readOnly?: boolean;
    timeoutMs?: number;
    rawStdout?: boolean;
    envOverrides?: NodeJS.ProcessEnv;
  } = {},
): Promise<GitResult> {
  const fullArgs = [
    ...(options.readOnly ? ["--no-optional-locks"] : []),
    "-c",
    "core.quotepath=false",
    "-C",
    cwd,
    ...args,
  ];
  return new Promise((resolve) => {
    execFile(
      "git",
      fullArgs,
      {
        encoding: "utf8",
        timeout: options.timeoutMs ?? 15_000,
        maxBuffer: 4 * 1024 * 1024,
        env: sanitizedGitEnv(options.envOverrides),
      },
      (error, stdout, stderr) => {
        const rawOut = typeof stdout === "string" ? stdout : String(stdout ?? "");
        const out = options.rawStdout ? rawOut : rawOut.trimEnd();
        const errText = typeof stderr === "string" ? stderr.trim() : String(stderr ?? "").trim();
        if (!error) {
          resolve({ ok: true, stdout: out, stderr: errText });
          return;
        }
        const e = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string };
        const numericCode = typeof e.code === "number" ? e.code : null;
        const text =
          errText ||
          out ||
          e.message ||
          (e.killed ? "git command timed out" : "git command failed");
        resolve({
          ok: false,
          stdout: out,
          stderr: redactSecrets(text).slice(0, 500),
          code: numericCode,
          timedOut: e.killed === true || e.signal === "SIGTERM",
        });
      },
    );
  });
}

function readSafeFile(filePath: string, maxBytes = MAX_STATUS_FILE_BYTES): string | null {
  const lstat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!lstat || lstat.isSymbolicLink() || !lstat.isFile()) return null;
  const fd = fs.openSync(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function fsyncFileAndDirectory(filePath: string) {
  try {
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* Best-effort durability */
  }
  try {
    const dirFd = fs.openSync(path.dirname(filePath), fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    /* Directory fsync is unavailable on some platforms */
  }
}

function writePrivateJsonAtomic(filePath: string, value: unknown) {
  const existing = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw Error("Unsafe private JSON target");
  }
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fsyncFileAndDirectory(tmp);
    fs.renameSync(tmp, filePath);
    fsyncFileAndDirectory(filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Derives the latest publish receipt from `.syn-memory/history.json` instead of
 * reading or creating the retired `kb-sync-publish.json` parallel state file.
 */
export function deriveLastKbPublishFromHistory(kbDir: string): KbSyncPublishResult | null {
  try {
    const base = fs.lstatSync(kbDir, { throwIfNoEntry: false });
    if (!base || base.isSymbolicLink() || !base.isDirectory()) return null;
    const historyPath = path.join(fs.realpathSync(kbDir), ".syn-memory", "history.json");
    const raw = readSafeFile(historyPath, 4 * 1024 * 1024);
    if (!raw) return null;
    const parsed = z.array(historySyncEntrySchema).safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    for (const item of parsed.data) {
      if (item.kbSync) return item.kbSync;
    }
    return null;
  } catch {
    return null;
  }
}

function parseGitdirFile(file: string): string | null {
  const raw = readSafeFile(file, 4096)?.trim();
  const match = /^gitdir:\s*(.+)$/i.exec(raw ?? "");
  return match ? match[1].trim() : null;
}

export function resolveKbGitRepo(kbDir: string): KbGitRepoInfo | null {
  try {
    const stat = fs.lstatSync(kbDir, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return null;
    const realKbDir = fs.realpathSync(kbDir);
    let dir = realKbDir;
    for (let depth = 0; depth <= 5; depth++) {
      const gitMarker = path.join(dir, ".git");
      const markerStat = fs.lstatSync(gitMarker, { throwIfNoEntry: false });
      if (markerStat) {
        let gitDir = gitMarker;
        if (markerStat.isFile()) {
          const target = parseGitdirFile(gitMarker);
          if (!target) return null;
          gitDir = path.resolve(dir, target);
        } else if (!markerStat.isDirectory()) {
          return null;
        }
        const repoRoot = fs.realpathSync(dir);
        const rel = path.relative(repoRoot, realKbDir);
        const relParts = rel.split(path.sep).filter(Boolean);
        return {
          repoRoot,
          gitDir,
          gitCommonDir: gitDir,
          prefix: relParts.length ? relParts.join("/") + "/" : "",
        };
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  } catch {
    return null;
  }
}

export async function resolveKbGitRepoAsync(kbDir: string): Promise<KbGitRepoInfo | null> {
  try {
    const stat = fs.lstatSync(kbDir, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return null;
    const realKbDir = fs.realpathSync(kbDir);
    const top = await runGit(realKbDir, ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], {
      readOnly: true,
      timeoutMs: 4000,
    });
    if (!top.ok) return null;
    const [rawTop, rawGitDir, rawCommonDir] = top.stdout.split(/\r?\n/);
    if (!rawTop || !rawGitDir) return null;
    const repoRoot = fs.realpathSync(rawTop.trim());
    const rel = path.relative(repoRoot, realKbDir);
    if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep)) return null;
    const relParts = rel.split(path.sep).filter(Boolean);
    if (relParts.length > 5) return null;
    if (!fs.lstatSync(path.join(repoRoot, ".git"), { throwIfNoEntry: false })) return null;
    const gitDir = path.resolve(realKbDir, rawGitDir.trim());
    const gitCommonDir = path.resolve(realKbDir, (rawCommonDir || rawGitDir).trim());
    return {
      repoRoot,
      gitDir,
      gitCommonDir,
      prefix: relParts.length ? relParts.join("/") + "/" : "",
    };
  } catch {
    return null;
  }
}

export function ensureLocalGitExclude(gitCommonDir: string) {
  try {
    const infoDir = path.join(gitCommonDir, "info");
    const infoStat = fs.lstatSync(infoDir, { throwIfNoEntry: false });
    if (infoStat?.isSymbolicLink()) return;
    fs.mkdirSync(infoDir, { recursive: true });
    const excludeFile = path.join(infoDir, "exclude");
    const exStat = fs.lstatSync(excludeFile, { throwIfNoEntry: false });
    if (exStat?.isSymbolicLink()) return;
    const existing = exStat?.isFile() ? fs.readFileSync(excludeFile, "utf8") : "";
    const lines = new Set(existing.split(/\r?\n/).map((s) => s.trim()));
    const needed = [".vault-index/", ".syn-memory/", "**/.syn-memory/"].filter((rule) => !lines.has(rule));
    if (!needed.length) return;
    const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
    fs.writeFileSync(excludeFile, existing + prefix + needed.join("\n") + "\n", "utf8");
  } catch {
    /* Non-fatal local exclude helper */
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function readLockOwner(lockDir: string): { pid: number | null; token: string | null; shellCompatible: boolean } {
  const pidText = readSafeFile(path.join(lockDir, "pid"), 128)?.trim() ?? "";
  const ownerText = readSafeFile(path.join(lockDir, "owner.json"), 4096);
  let owner: { pid?: unknown; token?: unknown } = {};
  if (ownerText) {
    try {
      owner = JSON.parse(ownerText);
    } catch {
      owner = {};
    }
  }
  const numericPid = Number.parseInt(pidText, 10);
  const ownerPid = typeof owner.pid === "number" ? owner.pid : Number.NaN;
  return {
    pid: Number.isSafeInteger(ownerPid) && ownerPid > 0 ? ownerPid : Number.isSafeInteger(numericPid) && numericPid > 0 ? numericPid : null,
    token: typeof owner.token === "string" && owner.token ? owner.token : null,
    shellCompatible: ownerText === null,
  };
}

function writeLockReclaimWarning(indexDir: string, detail: string) {
  try {
    writePrivateJsonAtomic(path.join(indexDir, "sync-lock-warning.json"), {
      at: new Date().toISOString(),
      detail: redactSecrets(detail).slice(0, 400),
    });
  } catch {
    /* Diagnostic only */
  }
}

function reclaimStaleVaultLock(lockDir: string, indexDir: string): boolean {
  const tombstone = `${lockDir}.stale-${process.pid}-${randomUUID()}`;
  try {
    fs.renameSync(lockDir, tombstone);
  } catch {
    return false;
  }
  try {
    const entries = fs.readdirSync(tombstone, { withFileTypes: true });
    const unknown = entries.filter((entry) => !["pid", "owner.json"].includes(entry.name));
    for (const entry of entries) {
      if (!["pid", "owner.json"].includes(entry.name)) continue;
      const target = path.join(tombstone, entry.name);
      const st = fs.lstatSync(target, { throwIfNoEntry: false });
      if (st?.isFile() && !st.isSymbolicLink()) fs.unlinkSync(target);
    }
    if (unknown.length) {
      writeLockReclaimWarning(
        indexDir,
        `回收了一个含有未知内容的陈旧同步锁；未知内容已保留在 ${path.basename(tombstone)}，未递归删除`,
      );
      return true;
    }
    fs.rmdirSync(tombstone);
    return true;
  } catch (err) {
    writeLockReclaimWarning(
      indexDir,
      `陈旧同步锁已隔离为 ${path.basename(tombstone)}，但清理元数据失败：${err instanceof Error ? err.message : String(err)}`,
    );
    return true;
  }
}

export class VaultSyncLockBusyError extends Error {
  readonly code = "VAULT_LOCK_BUSY";
  readonly status = 409;
  constructor(message = "等待知识库同步锁（.vault-index/sync.lock）超时，可能有外部同步正在运行") {
    super(message);
    this.name = "VaultSyncLockBusyError";
  }
}

export async function withVaultSyncLock<T>(repoRoot: string, fn: () => Promise<T> | T): Promise<T> {
  const realRoot = fs.realpathSync(repoRoot);
  if (activeProcessLocks.has(realRoot)) {
    throw Error("Concurrent in-process KB git sync on " + realRoot);
  }
  const indexDir = path.join(realRoot, ".vault-index");
  const idxStat = fs.lstatSync(indexDir, { throwIfNoEntry: false });
  if (idxStat?.isSymbolicLink()) throw Error("Unsafe .vault-index symlink");
  fs.mkdirSync(indexDir, { recursive: true });
  const lockDir = path.join(indexDir, "sync.lock");
  const token = randomUUID();

  activeProcessLocks.add(realRoot);
  let acquired = false;
  try {
    const deadline = Date.now() + LOCK_MAX_WAIT_MS;
    while (!acquired) {
      const lockStat = fs.lstatSync(lockDir, { throwIfNoEntry: false });
      if (lockStat?.isSymbolicLink()) throw Error("Unsafe sync.lock symlink");
      try {
        fs.mkdirSync(lockDir, { mode: 0o700 });
        acquired = true;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        const owner = readLockOwner(lockDir);
        const staleByPid = owner.pid !== null && !isPidAlive(owner.pid);
        const staleMetadata =
          owner.pid === null && Date.now() - (fs.lstatSync(lockDir, { throwIfNoEntry: false })?.mtimeMs ?? 0) > 10_000;
        if (staleByPid || staleMetadata) {
          if (reclaimStaleVaultLock(lockDir, indexDir)) continue;
        }
        if (Date.now() >= deadline) {
          throw new VaultSyncLockBusyError();
        }
        await delay(LOCK_POLL_MS);
      }
    }

    fs.writeFileSync(path.join(lockDir, "pid"), `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });
    const ownerTmp = path.join(lockDir, `.owner-${token}.tmp`);
    fs.writeFileSync(
      ownerTmp,
      JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() }),
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
    fs.renameSync(ownerTmp, path.join(lockDir, "owner.json"));
    const owner = readLockOwner(lockDir);
    if (owner.token !== token || owner.pid !== process.pid) throw Error("知识库同步锁所有权校验失败");

    return await fn();
  } finally {
    if (acquired) {
      try {
        const owner = readLockOwner(lockDir);
        if (owner.token === token && owner.pid === process.pid) {
          for (const name of ["pid", "owner.json"]) {
            const target = path.join(lockDir, name);
            const st = fs.lstatSync(target, { throwIfNoEntry: false });
            if (st?.isFile() && !st.isSymbolicLink()) fs.unlinkSync(target);
          }
          try {
            fs.rmdirSync(lockDir);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
              writeLockReclaimWarning(indexDir, "同步锁目录含有额外内容，已保留而未递归删除");
            }
          }
        }
      } catch {
        /* Lock release must not mask the publish result */
      }
    }
    activeProcessLocks.delete(realRoot);
  }
}

function isRebaseInProgress(gitDir: string): boolean {
  return (
    fs.existsSync(path.join(gitDir, "rebase-merge")) ||
    fs.existsSync(path.join(gitDir, "rebase-apply"))
  );
}

function isMergeOrRebaseInProgress(gitDir: string): boolean {
  return isRebaseInProgress(gitDir) || fs.existsSync(path.join(gitDir, "MERGE_HEAD"));
}

export function extractSshHostFromRemote(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (
    !trimmed ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    /^(?:file|https?|git):\/\//i.test(trimmed)
  ) {
    return null;
  }
  const sshProto = /^ssh:\/\/(?:[^@/]+@)?([^/:@]+)(?::\d+)?(?:\/|$)/i.exec(trimmed);
  if (sshProto?.[1]) return sshProto[1];
  const scpLike = /^(?:[^@/]+@)?([^/:@]+):.+$/.exec(trimmed);
  return scpLike?.[1] ?? null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function canFallbackToTailscale(
  originUrl: string,
  homeDir: string = os.homedir(),
  fallbackHost?: string,
): boolean {
  if (process.env.SYN_V2_KB_DISABLE_TAILSCALE_FALLBACK === "1") return false;
  const trimmed = originUrl.trim();
  const sshHost = extractSshHostFromRemote(trimmed);
  if (!sshHost) return false;
  if (fs.existsSync(trimmed)) return false;
  const targetFallback = fallbackHost?.trim() || `${sshHost}-ts`;
  const sshConfig = readSafeFile(path.join(homeDir, ".ssh", "config"), 256 * 1024);
  if (!sshConfig) return false;
  const hostRe = new RegExp(`(?:^|\\s)Host\\s+[^\\r\\n]*\\b${escapeRegExp(targetFallback)}\\b`, "m");
  return hostRe.test(sshConfig);
}

function fileURLToPathSafe(url: string): string {
  const parsed = new URL(url);
  return decodeURIComponent(parsed.pathname).replace(/\\/g, "/");
}

export function normalizeRemoteUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fs.realpathSync(fileURLToPathSafe(trimmed));
    } catch {
      return fileURLToPathSafe(trimmed);
    }
  }
  if (trimmed.startsWith("/") || /^[A-Za-z]:\//.test(trimmed)) {
    try {
      return fs.realpathSync(trimmed);
    } catch {
      return path.resolve(trimmed).replace(/\\/g, "/");
    }
  }
  return trimmed.replace(/\.git$/i, ".git").toLowerCase();
}

export function isDefaultCenterRemote(normalized: string, configuredCenterRemote?: string): boolean {
  const configured = configuredCenterRemote?.trim();
  if (!configured || !normalized.trim()) return false;
  return normalizeRemoteUrl(configured) === normalizeRemoteUrl(normalized);
}

function readGitConfigValue(gitDir: string, sectionRe: RegExp, keyRe: RegExp): string | null {
  const raw = readSafeFile(path.join(gitDir, "config"), 256 * 1024);
  if (!raw) return null;
  const re = new RegExp(sectionRe.source, sectionRe.flags.includes("g") ? sectionRe.flags : `${sectionRe.flags}g`);
  let value: string | null = null;
  for (const header of raw.matchAll(re)) {
    const rest = raw.slice((header.index ?? 0) + header[0].length);
    const end = rest.search(/^\[/m);
    const line = keyRe.exec(end >= 0 ? rest.slice(0, end) : rest);
    if (line?.[1]?.trim()) value = line[1].trim();
  }
  return value;
}

export function readOriginUrlFromGitConfig(gitDir: string): string | null {
  return readGitConfigValue(gitDir, /^\[remote\s+"origin"\]\s*$/im, /^\s*url\s*=\s*(.+?)\s*$/im);
}

function hasRegularSyncStatusFile(repoRoot: string): boolean {
  const indexDir = path.join(repoRoot, ".vault-index");
  const idxStat = fs.lstatSync(indexDir, { throwIfNoEntry: false });
  if (!idxStat || idxStat.isSymbolicLink() || !idxStat.isDirectory()) return false;
  const st = fs.lstatSync(path.join(indexDir, "sync-status.json"), { throwIfNoEntry: false });
  return Boolean(st && !st.isSymbolicLink() && st.isFile());
}

export function isCenterVaultOrigin(kbDir: string, dataDir?: string): boolean {
  const repo = resolveKbGitRepo(kbDir);
  if (!repo) return false;
  if (readGitConfigValue(repo.gitDir, /^\[syn\]\s*$/im, /^\s*centervault\s*=\s*(.+?)\s*$/im)?.toLowerCase() === "true") return true;
  if (hasRegularSyncStatusFile(repo.repoRoot)) return true;
  const originUrl = readOriginUrlFromGitConfig(repo.gitDir);
  if (!originUrl) return false;
  const envRemote = process.env.SYN_V2_KB_PUBLISH_REMOTE?.trim();
  if (envRemote && isDefaultCenterRemote(originUrl, envRemote)) return true;
  if (!dataDir) return false;
  const settings = loadRuntimeSettings(dataDir);
  if (settings.kbPublishRemote && isDefaultCenterRemote(originUrl, settings.kbPublishRemote)) return true;
  const sshHost = extractSshHostFromRemote(originUrl)?.toLowerCase();
  if (!sshHost || !settings.kbPrimary) return false;
  return [settings.kbPrimary.host, settings.kbPrimary.fallbackHost].some((h) => h?.trim().toLowerCase() === sshHost);
}

function splitNullOutput(stdout: string): string[] { return stdout.split("\0").filter(Boolean); }

function isIgnoredInternalPath(repoPath: string): boolean {
  const raw = repoPath.replace(/^"(.*)"$/, "$1").replace(/\\/g, "/");
  return raw === ".vault-index" || raw.startsWith(".vault-index/") || raw === ".syn-memory" || raw.startsWith(".syn-memory/") || raw.includes("/.syn-memory/");
}

function readSyncScriptStatus(repoRoot: string): z.infer<typeof syncScriptFileSchema> | null {
  try {
    if (!hasRegularSyncStatusFile(repoRoot)) return null;
    const raw = readSafeFile(path.join(repoRoot, ".vault-index", "sync-status.json"));
    const parsed = raw ? syncScriptFileSchema.safeParse(JSON.parse(raw)) : null;
    return parsed?.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function describeStatus(params: {
  state: KbSyncState;
  writeMode: KbWriteMode;
  dirtyCount: number;
  aheadCount: number;
  behindCount: number;
  inspectError?: string | null;
  syncScriptDetail?: string;
  lastPublish: KbSyncPublishResult | null;
}): { summary: string; actionHint: string | null } {
  const { state, writeMode, dirtyCount, aheadCount, behindCount, inspectError, syncScriptDetail, lastPublish } = params;
  switch (state) {
    case "inspect_pending":
      return {
        summary: "正在后台检查知识库 Git 同步状态",
        actionHint: null,
      };
    case "inspect_failed":
      return {
        summary: `知识库 Git 状态检查失败：${inspectError ?? "未知原因"}`,
        actionHint: "请检查仓库索引锁、磁盘权限与 Git 仓库完整性；状态恢复前不要把当前告警视为健康。",
      };
    case "publish_pending":
      return {
        summary: "知识库写入结果正在与远端知识主本核对中",
        actionHint: null,
      };
    case "not_git_repo":
      return {
        summary: writeMode === "read-only" ? "本机知识库只读（非 Git 目录）" : "知识库为本地目录（未接入主本同步）",
        actionHint: null,
      };
    case "read_only":
      return {
        summary: "本机知识库已设为只读，仅拉取远端更新、禁止本机直接写入",
        actionHint: null,
      };
    case "up_to_date":
      return {
        summary: lastPublish?.usedTailscale
          ? "知识库已与远端知识主本保持同步（经 Tailscale）"
          : "知识库已与中心仓保持最新同步",
        actionHint: null,
      };
    case "fast_forwarded":
      return {
        summary: "知识库已顺利快进到远端知识主本最新版本",
        actionHint: null,
      };
    case "ff_blocked_by_local_changes":
      return {
        summary: `知识库快进同步被本地未提交改动挡住（精华层脏文件 ${dirtyCount} 项，落后远端 ${behindCount} 次提交）`,
        actionHint:
          syncScriptDetail
            ? `原因：${syncScriptDetail}。请检查只读镜像工作树中的未提交改动。`
            : "请检查本机只读镜像中的未提交改动，恢复干净状态后重新拉取。",
      };
    case "fetch_failed":
      return {
        summary: "知识库无法连接远端知识主本（拉取远端更新失败）",
        actionHint: "请检查本机公网 SSH 或 Tailscale 回退线路连通性。",
      };
    case "diverged":
      return {
        summary: `知识库镜像与远端知识主本历史分叉（本地超前 ${aheadCount} 次、落后 ${behindCount} 次提交）`,
        actionHint: "本机只读镜像出现分叉提交，请清理或重置回远端知识主本 main。",
      };
    case "publish_failed":
      return {
        summary: "最近一次写入远端知识主本未成功（本机镜像保持只读未改动）",
        actionHint: lastPublish?.detail
          ? `${lastPublish.detail}。本机镜像未改脏，待连通恢复后重试写入。`
          : "本机镜像未改脏，请检查远端知识主本连通性后重试。",
      };
    case "local_ahead_unpublished":
      return {
        summary: `本机镜像存在 ${aheadCount} 次意外本地提交`,
        actionHint: "只读镜像不应产生本地提交，请核对并同步回远端知识主本。",
      };
    case "dirty_working_tree":
      return {
        summary: `知识库精华层有 ${dirtyCount} 个未提交或未跟踪文件，可能阻挡快进同步`,
        actionHint: "只读镜像不允许手工修改，请清理或备份精华层脏文件。",
      };
    case "index_rebuild_failed":
      return {
        summary: "知识库内容已更新，但本地索引状态异常",
        actionHint: syncScriptDetail ?? "请检查检索索引服务状态。",
      };
  }
}

export function resolveConfiguredKbDir(dataDir: string = defaultDataDir(), explicitKbDir?: string): string {
  return resolveConfiguredOrDefaultKbDir(dataDir, explicitKbDir);
}

function statusCacheKey(kbDir: string, dataDir: string, writeMode?: KbWriteMode) {
  return `${dataDir}::${kbDir}::${writeMode ?? "auto"}`;
}

export function invalidateKbSyncStatusCache(kbDir?: string, dataDir = defaultDataDir()) {
  if (!kbDir) {
    statusCache.clear();
    statusPlaceholders.clear();
    return;
  }
  const resolved = resolveConfiguredKbDir(dataDir, kbDir);
  for (const key of [...statusCache.keys()]) {
    if (key.startsWith(`${dataDir}::${resolved}::`)) statusCache.delete(key);
  }
  for (const key of [...statusPlaceholders.keys()]) {
    if (key.startsWith(`${dataDir}::${resolved}::`)) statusPlaceholders.delete(key);
  }
}

export function buildSettingsFailSafeStatus(
  issue: SettingsLoadIssue,
  isGitRepo: boolean,
): KbSyncStatus {
  return KbSyncStatus.parse({
    healthy: false,
    state: "read_only",
    writeMode: "read-only",
    isGitRepo,
    dirtyCount: 0,
    dirtyEssenceCount: 0,
    dirtyOtherCount: 0,
    aheadCount: 0,
    behindCount: 0,
    syncScriptState: null,
    lastPublish: null,
    summary: redactSecrets(
      `settings.json 损坏或关键字段失效（${issue.message}），拒绝退回空沙箱，已保护为只读模式`,
    ),
    actionHint: redactSecrets(
      `请检查并修复 ${issue.file} 中的 JSON 语法或 kbDir / kbPrimary 配置后重启内核。`,
    ),
    checkedAt: new Date().toISOString(),
  });
}

function sameResolvedPath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  if (ra === rb) return true;
  try {
    return fs.realpathSync(ra) === fs.realpathSync(rb);
  } catch {
    return false;
  }
}

function resolveActiveSettingsFailSafeIssue(
  kbDir: string | undefined,
  dataDir: string,
  configuredKbDir?: string,
): SettingsLoadIssue | null {
  if (process.env.SYN_V2_KB_DIR) return null;
  const issue = getFatalKbSettingsIssue(dataDir);
  if (!issue) return null;
  if (!kbDir) return issue;
  if (isDefaultLocalKbPath(kbDir, dataDir)) return issue;
  if (configuredKbDir && sameResolvedPath(kbDir, configuredKbDir)) return issue;
  return null;
}

function placeholderStatus(kbDir: string, dataDir: string, writeMode: KbWriteMode): KbSyncStatus {
  const repo = resolveKbGitRepo(kbDir);
  const settingsFailSafe = resolveActiveSettingsFailSafeIssue(kbDir, dataDir, loadRuntimeSettings(dataDir).kbDir);
  if (settingsFailSafe) {
    return buildSettingsFailSafeStatus(settingsFailSafe, !!repo);
  }
  const lastPublish = deriveLastKbPublishFromHistory(kbDir);
  const primaryProj = getRegisteredPrimaryProjection(kbDir);
  const state: KbSyncState = writeMode === "read-only" ? "read_only" : repo ? "inspect_pending" : "not_git_repo";
  const { summary, actionHint } = describeStatus({
    state,
    writeMode,
    dirtyCount: 0,
    aheadCount: 0,
    behindCount: 0,
    lastPublish,
  });
  return KbSyncStatus.parse({
    healthy: primaryProj ? primaryProj.healthy : true,
    state: primaryProj?.stateOverride ?? state,
    writeMode,
    isGitRepo: !!repo,
    dirtyCount: 0,
    dirtyEssenceCount: 0,
    dirtyOtherCount: 0,
    aheadCount: 0,
    behindCount: 0,
    syncScriptState: null,
    lastPublish,
    summary: primaryProj?.summary ?? summary,
    actionHint: primaryProj ? primaryProj.actionHint : actionHint,
    checkedAt: new Date().toISOString(),
    ...(primaryProj ? { primary: primaryProj.primary } : {}),
  });
}

function parsePorcelainZ(stdout: string): string[] {
  const entries = splitNullOutput(stdout);
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C" || entry[1] === "R" || entry[1] === "C") i++;
  }
  return paths.filter((p) => !isIgnoredInternalPath(p));
}

function readFetchHeadSnapshot(gitDir: string): { lastContactAt?: string; mirrorAgeMs?: number } {
  try {
    const st = fs.lstatSync(path.join(gitDir, "FETCH_HEAD"), { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return {};
    return {
      lastContactAt: new Date(st.mtimeMs).toISOString(),
      mirrorAgeMs: Math.max(0, Date.now() - st.mtimeMs),
    };
  } catch {
    return {};
  }
}

async function inspectKbSyncStatusAsync(
  kbDir: string | undefined,
  dataDir: string,
  explicitWriteMode?: KbWriteMode,
): Promise<KbSyncStatus> {
  const resolvedKbDir = resolveConfiguredKbDir(dataDir, kbDir);
  const settings = loadRuntimeSettings(dataDir);
  const settingsFailSafe = resolveActiveSettingsFailSafeIssue(resolvedKbDir, dataDir, settings.kbDir);
  const configuredPrimary = settings.kbPrimary && settings.kbPrimary.enabled !== false ? settings.kbPrimary : null;
  const primaryProj = getRegisteredPrimaryProjection(resolvedKbDir);
  const writeMode = explicitWriteMode ?? resolveKbWriteMode(dataDir);
  const lastPublish = deriveLastKbPublishFromHistory(resolvedKbDir);
  const repo = await resolveKbGitRepoAsync(resolvedKbDir);

  if (settingsFailSafe) {
    return buildSettingsFailSafeStatus(settingsFailSafe, !!repo);
  }

  if (!repo) {
    const state: KbSyncState = writeMode === "read-only" ? "read_only" : "not_git_repo";
    const { summary, actionHint } = describeStatus({
      state,
      writeMode,
      dirtyCount: 0,
      aheadCount: 0,
      behindCount: 0,
      lastPublish,
    });
    return KbSyncStatus.parse({
      healthy: true,
      state,
      writeMode,
      isGitRepo: false,
      dirtyCount: 0,
      dirtyEssenceCount: 0,
      dirtyOtherCount: 0,
      aheadCount: 0,
      behindCount: 0,
      syncScriptState: null,
      lastPublish,
      summary,
      actionHint,
      checkedAt: new Date().toISOString(),
    });
  }

  const centerOrigin = isCenterVaultOrigin(repo.repoRoot, dataDir);
  const isFailSafeReadOnly =
    centerOrigin && !configuredPrimary && !primaryProj && writeMode !== "read-only";

  const syncScript = readSyncScriptStatus(repo.repoRoot);
  const syncScriptState = syncScript?.state ?? null;
  const gitErrors: string[] = [];
  const [statusRes, branchRes, headSha] = await Promise.all([
    runGit(repo.repoRoot, ["status", "--porcelain=v1", "-z", "-unormal"], {
      readOnly: true,
      timeoutMs: 5000,
    }),
    runGit(repo.repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      readOnly: true,
      timeoutMs: 3000,
    }),
    runGit(repo.repoRoot, ["rev-parse", "--verify", "HEAD"], {
      readOnly: true,
      timeoutMs: 2000,
    }),
  ]);
  if (!statusRes.ok) gitErrors.push(`git status 失败：${statusRes.stderr}`);
  if (!headSha.ok) gitErrors.push(`git rev-parse HEAD 失败：${headSha.stderr}`);

  const dirtyRepoPaths = statusRes.ok ? parsePorcelainZ(statusRes.stdout) : [];
  const dirtyEssencePaths = dirtyRepoPaths.filter((p) => !repo.prefix || p.startsWith(repo.prefix));
  const dirtyEssenceCount = dirtyEssencePaths.length;
  const dirtyOtherCount = Math.max(0, dirtyRepoPaths.length - dirtyEssenceCount);

  let aheadCount = 0;
  let behindCount = 0;
  const branch = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : "main";
  const remoteRef = `origin/${branch}`;
  const hasRemoteRef = await runGit(repo.repoRoot, ["rev-parse", "--verify", "--quiet", remoteRef], {
    readOnly: true,
    timeoutMs: 3000,
  });
  if (hasRemoteRef.ok) {
    const counts = await runGit(repo.repoRoot, ["rev-list", "--left-right", "--count", `HEAD...${remoteRef}`], {
      readOnly: true,
      timeoutMs: 4000,
    });
    if (counts.ok) {
      const [aheadStr, behindStr] = counts.stdout.trim().split(/\s+/);
      aheadCount = Math.max(0, Number.parseInt(aheadStr ?? "0", 10) || 0);
      behindCount = Math.max(0, Number.parseInt(behindStr ?? "0", 10) || 0);
    } else {
      gitErrors.push(`git rev-list 失败：${counts.stderr}`);
    }
  } else if (hasRemoteRef.stderr) {
    gitErrors.push(`无法读取远端跟踪引用：${hasRemoteRef.stderr}`);
  }

  const fetchHeadInfo = readFetchHeadSnapshot(repo.gitDir);
  const fallbackPrimary: KbSyncPrimaryStatus | undefined = primaryProj
    ? primaryProj.primary
    : configuredPrimary
      ? {
          host: configuredPrimary.host,
          route: "none",
          reachable: true,
          ...(headSha.ok && headSha.stdout.trim() ? { mirrorHead: headSha.stdout.trim() } : {}),
          ...fetchHeadInfo,
        }
      : undefined;

  if (isFailSafeReadOnly) {
    return KbSyncStatus.parse({
      healthy: false,
      state: "read_only",
      writeMode: "read-only",
      isGitRepo: true,
      dirtyCount: dirtyEssenceCount,
      dirtyEssenceCount,
      dirtyOtherCount,
      aheadCount,
      behindCount,
      syncScriptState,
      lastPublish,
      summary: "检测到中心知识库仓库但未登记 kbPrimary，已强制锁死为安全只读模式（拒绝本地直写）",
      actionHint: "请在 settings.json 登记 kbPrimary（host 与可选 fallbackHost）后重启内核。",
      checkedAt: new Date().toISOString(),
    });
  }

  if (gitErrors.length) {
    const state: KbSyncState = "inspect_failed";
    const inspectError = gitErrors.join("；");
    const { summary, actionHint } = describeStatus({
      state,
      writeMode,
      dirtyCount: dirtyEssenceCount,
      aheadCount,
      behindCount,
      inspectError,
      syncScriptDetail: syncScript?.detail,
      lastPublish,
    });
    return KbSyncStatus.parse({
      healthy: false,
      state,
      writeMode,
      isGitRepo: true,
      dirtyCount: dirtyEssenceCount,
      dirtyEssenceCount,
      dirtyOtherCount,
      aheadCount,
      behindCount,
      syncScriptState,
      lastPublish,
      summary: redactSecrets(summary),
      actionHint: actionHint ? redactSecrets(actionHint) : null,
      checkedAt: new Date().toISOString(),
      ...(fallbackPrimary ? { primary: fallbackPrimary } : {}),
    });
  }

  const rebaseActive = isMergeOrRebaseInProgress(repo.gitDir);
  const scriptEpoch = syncScript?.checked_at ? Date.parse(syncScript.checked_at) : Number.NaN;
  const publishEpoch = lastPublish?.at ? Date.parse(lastPublish.at) : Number.NaN;
  const publishNewerOrSameSecond =
    !!lastPublish &&
    (Number.isNaN(scriptEpoch) || (!Number.isNaN(publishEpoch) && publishEpoch >= scriptEpoch));
  const publishSupersededScript = !!lastPublish && lastPublish.status === "ok" && publishNewerOrSameSecond;
  const failedPathSet = new Set((lastPublish?.paths ?? []).map((p) => repo.prefix + p));
  const failedPathsStillDirty = dirtyEssencePaths.some((p) => failedPathSet.has(p));
  const publishExternallyResolved =
    lastPublish?.status === "failed" &&
    aheadCount === 0 &&
    !failedPathsStillDirty &&
    !Number.isNaN(scriptEpoch) &&
    ["up_to_date", "fast_forwarded"].includes(syncScriptState ?? "");

  let state: KbSyncState;
  let healthy = true;

  if (
    rebaseActive ||
    (aheadCount > 0 && behindCount > 0) ||
    (syncScriptState === "diverged" && !publishSupersededScript)
  ) {
    state = "diverged";
    healthy = false;
  } else if (lastPublish?.status === "failed" && publishNewerOrSameSecond && !publishExternallyResolved && !primaryProj) {
    state = "publish_failed";
    healthy = false;
  } else if (
    syncScriptState === "index_rebuild_failed" &&
    !publishSupersededScript &&
    !(primaryProj?.healthy && dirtyEssenceCount === 0 && aheadCount === 0)
  ) {
    state = "index_rebuild_failed";
    healthy = false;
  } else if (syncScriptState === "fetch_failed" && !publishSupersededScript && !primaryProj) {
    state = "fetch_failed";
    healthy = false;
  } else if (
    syncScriptState === "ff_blocked_by_local_changes" &&
    ((!publishSupersededScript && !(primaryProj?.healthy && dirtyEssenceCount === 0 && behindCount === 0)) ||
      dirtyEssenceCount > 0 ||
      behindCount > 0)
  ) {
    state = "ff_blocked_by_local_changes";
    healthy = false;
  } else if (lastPublish?.status === "failed" && !publishExternallyResolved && !primaryProj) {
    state = "publish_failed";
    healthy = false;
  } else if (
    (aheadCount > 0 && hasRemoteRef.ok) ||
    (syncScriptState === "local_ahead_unpublished" &&
      !publishSupersededScript &&
      !(primaryProj?.healthy && aheadCount === 0))
  ) {
    state = "local_ahead_unpublished";
    healthy = false;
  } else if (dirtyEssenceCount > 0) {
    state = "dirty_working_tree";
    healthy = false;
  } else if (primaryProj) {
    healthy = primaryProj.healthy;
    state = primaryProj.stateOverride ?? (writeMode === "read-only" ? "read_only" : "up_to_date");
  } else if (writeMode === "read-only") {
    state = "read_only";
    healthy = true;
  } else if (syncScriptState === "fast_forwarded") {
    state = "fast_forwarded";
    healthy = true;
  } else if (lastPublish?.status === "pending") {
    state = "publish_pending";
    healthy = true;
  } else {
    state = "up_to_date";
    healthy = true;
  }

  let { summary, actionHint } = describeStatus({
    state,
    writeMode,
    dirtyCount: dirtyEssenceCount,
    aheadCount,
    behindCount,
    syncScriptDetail: syncScript?.detail,
    lastPublish,
  });

  if (primaryProj && healthy === primaryProj.healthy && (!primaryProj.stateOverride || primaryProj.stateOverride === state)) {
    summary = primaryProj.summary;
    actionHint = primaryProj.actionHint;
  }

  return KbSyncStatus.parse({
    healthy,
    state,
    writeMode,
    isGitRepo: true,
    dirtyCount: dirtyEssenceCount,
    dirtyEssenceCount,
    dirtyOtherCount,
    aheadCount,
    behindCount,
    syncScriptState,
    lastPublish,
    summary: redactSecrets(summary),
    actionHint: actionHint ? redactSecrets(actionHint) : null,
    checkedAt: new Date().toISOString(),
    ...(fallbackPrimary ? { primary: fallbackPrimary } : {}),
  });
}

export async function refreshKbSyncStatus(
  kbDir?: string,
  dataDir: string = defaultDataDir(),
  explicitWriteMode?: KbWriteMode,
  options: { force?: boolean } = {},
): Promise<KbSyncStatus> {
  const resolvedKbDir = resolveConfiguredKbDir(dataDir, kbDir);
  const effectiveWriteMode = explicitWriteMode ?? resolveKbWriteMode(dataDir);
  const key = statusCacheKey(resolvedKbDir, dataDir, effectiveWriteMode);
  const cached = statusCache.get(key);
  if (!options.force && cached && Date.now() - cached.checkedAtMs < STATUS_CACHE_MS) return cached.value;
  const inflight = statusInflight.get(key);
  if (inflight) return inflight;
  const promise = inspectKbSyncStatusAsync(resolvedKbDir, dataDir, explicitWriteMode)
    .then((value) => {
      statusCache.set(key, { checkedAtMs: Date.now(), value });
      statusPlaceholders.delete(key);
      return value;
    })
    .finally(() => {
      if (statusInflight.get(key) === promise) statusInflight.delete(key);
    });
  statusInflight.set(key, promise);
  return promise;
}

export function inspectKbSyncStatus(
  kbDir?: string,
  dataDir: string = defaultDataDir(),
  explicitWriteMode?: KbWriteMode,
): KbSyncStatus {
  const resolvedKbDir = resolveConfiguredKbDir(dataDir, kbDir);
  const writeMode = explicitWriteMode ?? resolveKbWriteMode(dataDir);
  const key = statusCacheKey(resolvedKbDir, dataDir, writeMode);
  const cached = statusCache.get(key);
  if (!cached || Date.now() - cached.checkedAtMs >= STATUS_CACHE_MS) {
    void refreshKbSyncStatus(resolvedKbDir, dataDir, explicitWriteMode).catch(() => undefined);
  }
  if (cached?.value) return cached.value;
  let placeholder = statusPlaceholders.get(key);
  if (!placeholder) {
    placeholder = placeholderStatus(resolvedKbDir, dataDir, writeMode);
    statusPlaceholders.set(key, placeholder);
  }
  return placeholder;
}
