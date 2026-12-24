import { acquireDesktopLockPs1, releaseDesktopLockPs1 } from "../shared/desktopUpgrade/recoveryLaunchers";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import {
  DesktopVersionId, desktopInstallRecoveryDir, getDesktopRawFs, readDesktopUpgradeState,
  verifyAsarIntegrity, writeDesktopRecoveryLauncher, type DesktopUpgradeState,
} from "../shared/desktopUpgrade";
import { bootGuardPath } from "./safeMode";

export interface WinUpdaterPrecheckRequest { packageDir: string; installDir?: string; targetVersion?: string }
export interface WinUpdaterPrecheckResult {
  ok: boolean; mode: "win-delta" | "win-full"; targetVersion: string; expectedElectronVersion: string;
  currentElectronVersion: string; fileCount: number; installDir: string; errors: string[]; warnings: string[];
}
export interface WinUpdaterHandoffRequest {
  fleetJobId?: string;
  packageDir: string; installDir?: string; targetVersion?: string; relaunchAfter?: boolean; dryRun?: boolean;
}
export interface WinUpdaterHandoffResult {
  ok: boolean; scriptPath?: string; backupId?: string; installDir?: string; willQuit?: boolean; error?: string;
}
export interface WinUpdaterPrecheckOptions {
  currentElectronVersion?: string; defaultInstallDir?: string; platform?: NodeJS.Platform; env?: Record<string, string | undefined>;
}
export interface WinUpdaterHandoffOptions extends WinUpdaterPrecheckOptions {
  dataDir?: string; updaterDir?: string; targetPid?: number;
}
export interface WinUpdaterHandoffIpcDeps {
  ipcMain: Pick<IpcMain, "handle"> & { removeHandler?: (channel: string) => void };
  trusted: (event: IpcMainInvokeEvent) => void;
  dataDir: string;
  getInstallDir?: () => string | null | undefined;
  getCurrentElectronVersion?: () => string | undefined;
  getCurrentPid?: () => number;
  platform?: NodeJS.Platform;
  spawnDetached?: (command: string, args: string[], options: SpawnOptions) => Pick<ChildProcess, "pid" | "once" | "unref">;
  appQuit?: () => void; quitDelayMs?: number; updaterDir?: string;
}

interface DeltaManifestFile { relPath: string; sha256: string; size: number }
interface DeltaManifest {
  schemaVersion: 1; mode: "win-delta"; version: string; expectedElectronVersion: string;
  expectedElectronMajor: number; createdAt: string; files: DeltaManifestFile[];
}

const WIN_SYSTEM_EXACT_ROOTS = new Set(["program files", "program files (x86)", "programdata", "users"]);
const POSIX_SYSTEM_ROOTS = new Set([
  "/", "/bin", "/sbin", "/usr", "/usr/bin", "/usr/local", "/etc", "/var", "/opt", "/system", "/applications",
]);

function parseElectronMajor(version: unknown): number | null {
  if (typeof version === "number") return Number.isSafeInteger(version) && version > 0 ? version : null;
  if (typeof version !== "string") return null;
  const match = /^(\d+)(?:\.\d+)*(?:[-+].*)?$/.exec(version.trim().replace(/^[v^~>=<\s]+/, ""));
  const major = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(major) && major > 0 ? major : null;
}

const isAbsoluteAnyPlatform = (raw: string): boolean => path.isAbsolute(raw) || path.win32.isAbsolute(raw);
const containsForbiddenHostName = (raw: string): boolean => /poracode/i.test(raw);
const lstatRaw = (target: string): fs.Stats | null => { try { return getDesktopRawFs().lstatSync(target); } catch { return null; } };

function isCriticalSystemDirectory(dirPath: string): boolean {
  const norm = dirPath.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase() || "/";
  if (/^[a-z]:$/.test(norm) || norm === "/" || POSIX_SYSTEM_ROOTS.has(norm) || /^\/(?:bin|sbin|etc|system)\//.test(norm)) return true;
  const winMatch = /^([a-z]:)\/(.+)$/.exec(norm);
  if (!winMatch) return false;
  const rest = winMatch[2];
  return (
    rest === "windows" || rest.startsWith("windows/") || rest.startsWith("system volume information") ||
    rest.startsWith("$recycle.bin") || WIN_SYSTEM_EXACT_ROOTS.has(rest) ||
    /^users\/[^/]+(?:\/appdata(?:\/(?:local|roaming))?)?$/.test(rest)
  );
}

function isSourceOrGitRepo(dirPath: string): boolean {
  return lstatRaw(path.join(dirPath, ".git")) !== null ||
    (lstatRaw(path.join(dirPath, "src", "main", "main.ts")) !== null && lstatRaw(path.join(dirPath, "package.json")) !== null);
}

function normalizeManifestRelPath(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw || /[\0\r\n]/.test(raw)) return null;
  const norm = raw.replaceAll("\\", "/");
  if (norm.startsWith("/") || /^[A-Za-z]:/.test(norm)) return null;
  const parts = norm.split("/");
  if (parts.length < 2 || parts[0] !== "resources") return null;
  if (parts.some((seg) => !seg || seg === "." || seg === "..") || containsForbiddenHostName(norm)) return null;
  return norm;
}

function resolveInsideRaw(rootDir: string, relPath: string): string {
  const rfs = getDesktopRawFs();
  const root = path.resolve(rootDir);
  const rootStat = lstatRaw(root);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error(`根目录无效或为符号链接：${root}`);
  const realRoot = rfs.realpathSync(root);
  const norm = normalizeManifestRelPath(relPath);
  if (!norm) throw new Error(`非法相对路径：${relPath}`);
  const parts = norm.split("/");
  const full = path.resolve(root, ...parts);
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error(`路径越界：${norm}`);
  let cursor = root;
  for (const seg of parts) {
    cursor = path.join(cursor, seg);
    const st = lstatRaw(cursor);
    if (!st) break;
    if (st.isSymbolicLink()) throw new Error(`拒绝符号链接路径段：${path.relative(root, cursor)}`);
    const realCur = rfs.realpathSync(cursor);
    if (realCur !== realRoot && !realCur.startsWith(realRoot + path.sep)) throw new Error(`路径真实目标越界：${norm}`);
  }
  return full;
}

function readRawRegularFile(filePath: string): Buffer {
  const rfs = getDesktopRawFs();
  const st = lstatRaw(filePath);
  if (!st) throw new Error(`文件不存在：${filePath}`);
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`拒绝符号链接或非普通文件：${filePath}`);
  const fd = rfs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!rfs.fstatSync(fd).isFile()) throw new Error(`非普通文件句柄：${filePath}`);
    return rfs.readFileSync(fd);
  } finally {
    rfs.closeSync(fd);
  }
}

function pathsOverlap(a: string, b: string): boolean {
  const rfs = getDesktopRawFs();
  const realOrResolve = (p: string) => { try { return rfs.realpathSync(p); } catch { return path.resolve(p); } };
  const left = realOrResolve(a);
  const right = realOrResolve(b);
  return left === right || left.startsWith(right + path.sep) || right.startsWith(left + path.sep);
}

function collectResourcesActualFiles(pkgRoot: string): { relPaths: string[]; errors: string[] } {
  const rfs = getDesktopRawFs();
  const resRoot = path.join(pkgRoot, "resources");
  const st = lstatRaw(resRoot);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return { relPaths: [], errors: ["增量包缺少有效的 resources 目录或含符号链接"] };
  const relPaths: string[] = [];
  const errors: string[] = [];
  const walk = (dir: string) => {
    for (const entry of rfs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const est = lstatRaw(full);
      if (!est) continue;
      if (est.isSymbolicLink()) errors.push(`增量包内禁止包含符号链接：${path.relative(pkgRoot, full)}`);
      else if (est.isDirectory()) walk(full);
      else if (est.isFile()) relPaths.push(path.relative(pkgRoot, full).split(path.sep).join("/"));
      else errors.push(`增量包内含非法特殊文件：${path.relative(pkgRoot, full)}`);
    }
  };
  walk(resRoot);
  return { relPaths, errors };
}

function parseDeltaManifest(pkgRoot: string): { manifest: DeltaManifest | null; errors: string[] } {
  let rawObj: Record<string, unknown>;
  try { rawObj = JSON.parse(readRawRegularFile(path.join(pkgRoot, "delta-manifest.json")).toString("utf8")) as Record<string, unknown>; }
  catch (err) { return { manifest: null, errors: [`读取 delta-manifest.json 失败：${err instanceof Error ? err.message : String(err)}`] }; }
  const errors: string[] = [];
  if (rawObj.schemaVersion !== 1) errors.push("delta-manifest.json schemaVersion 必须为 1");
  if (rawObj.mode !== "win-delta") errors.push("delta-manifest.json mode 必须为 win-delta");
  const verParsed = DesktopVersionId.safeParse(rawObj.version);
  if (!verParsed.success) errors.push(`delta-manifest.json 版本号非法：${String(rawObj.version ?? "")}`);
  const expectedElectronVersion = typeof rawObj.expectedElectronVersion === "string" ? rawObj.expectedElectronVersion.trim() : "";
  const expectedMajorFromStr = parseElectronMajor(expectedElectronVersion);
  const expectedElectronMajor = typeof rawObj.expectedElectronMajor === "number" ? rawObj.expectedElectronMajor : -1;
  if (expectedMajorFromStr === null || expectedElectronMajor !== expectedMajorFromStr) errors.push("delta-manifest.json expectedElectronVersion / expectedElectronMajor 无效或不匹配");
  if (!Array.isArray(rawObj.files) || rawObj.files.length === 0) errors.push("delta-manifest.json files 列表为空");
  if (errors.length > 0) return { manifest: null, errors };
  const files: DeltaManifestFile[] = [];
  const seen = new Set<string>();
  for (const item of rawObj.files as unknown[]) {
    if (!item || typeof item !== "object" || Array.isArray(item)) { errors.push("delta-manifest.json 存在无效文件条目"); continue; }
    const rec = item as Record<string, unknown>;
    const relPath = normalizeManifestRelPath(rec.relPath);
    const sha = typeof rec.sha256 === "string" ? rec.sha256.toLowerCase() : "";
    const size = typeof rec.size === "number" ? rec.size : -1;
    if (!relPath) { errors.push(`非法 manifest 文件路径（必须位于 resources/ 且无穿越）：${String(rec.relPath ?? "")}`); continue; }
    if (seen.has(relPath)) { errors.push(`manifest 存在重复条目：${relPath}`); continue; }
    if (!/^[a-f0-9]{64}$/.test(sha)) errors.push(`manifest 条目 sha256 非法：${relPath}`);
    if (!Number.isSafeInteger(size) || size < 0) errors.push(`manifest 条目 size 非法：${relPath}`);
    seen.add(relPath);
    files.push({ relPath, sha256: sha, size });
  }
  if (errors.length > 0) return { manifest: null, errors };
  return { manifest: { schemaVersion: 1, mode: "win-delta", version: verParsed.data!, expectedElectronVersion, expectedElectronMajor, createdAt: typeof rawObj.createdAt === "string" ? rawObj.createdAt : "", files }, errors: [] };
}

export function precheckWinDeltaPackage(request: WinUpdaterPrecheckRequest, opts: WinUpdaterPrecheckOptions = {}): WinUpdaterPrecheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const rawPkg = typeof request?.packageDir === "string" ? request.packageDir.trim() : "";
  const rawInstall = typeof request?.installDir === "string" && request.installDir.trim()
    ? request.installDir.trim() : (opts.defaultInstallDir?.trim() ?? "");
  const currentElectronVersion = String(opts.currentElectronVersion ?? process.versions?.electron ?? "").trim();

  if (!rawPkg || !isAbsoluteAnyPlatform(rawPkg)) errors.push("packageDir 必须为非空绝对路径");
  else if (containsForbiddenHostName(rawPkg)) errors.push("拒绝包含禁用宿主标识的 packageDir 路径");
  if (!rawInstall || !isAbsoluteAnyPlatform(rawInstall)) errors.push("installDir 必须为非空绝对路径");
  else {
    if (containsForbiddenHostName(rawInstall)) errors.push("拒绝包含禁用宿主标识的 installDir 路径");
    if (isCriticalSystemDirectory(rawInstall)) errors.push(`拒绝指向系统关键目录的 installDir：${rawInstall}`);
  }

  const packageDir = rawPkg ? path.resolve(rawPkg) : "";
  const installDir = rawInstall ? path.resolve(rawInstall) : "";
  if (!errors.length) {
    const pkgStat = lstatRaw(packageDir);
    if (!pkgStat || pkgStat.isSymbolicLink() || !pkgStat.isDirectory()) errors.push(`packageDir 不存在或为符号链接：${packageDir}`);
    else if (isSourceOrGitRepo(packageDir)) errors.push(`packageDir 禁止指向源码/Git 仓库：${packageDir}`);
    const instStat = lstatRaw(installDir);
    if (instStat) {
      if (instStat.isSymbolicLink() || !instStat.isDirectory()) errors.push(`installDir 必须为普通目录（禁止符号链接）：${installDir}`);
      else if (isSourceOrGitRepo(installDir)) errors.push(`installDir 禁止指向源码/Git 仓库：${installDir}`);
      if (lstatRaw(path.join(installDir, "resources"))?.isSymbolicLink()) errors.push("installDir/resources 禁止为符号链接");
    }
    if (pathsOverlap(packageDir, installDir)) errors.push("packageDir 与 installDir 不可相同或互相包含");
  }

  const fail = (mode: "win-delta" | "win-full", errList: string[]): WinUpdaterPrecheckResult => ({
    ok: false, mode, targetVersion: request.targetVersion?.trim() ?? "", expectedElectronVersion: "",
    currentElectronVersion, fileCount: 0, installDir, errors: errList, warnings,
  });
  if (errors.length > 0) return fail("win-delta", errors);

  const parsed = parseDeltaManifest(packageDir);
  if (!parsed.manifest) return fail("win-delta", parsed.errors);
  const manifest = parsed.manifest;
  let mode: "win-delta" | "win-full" = "win-delta";
  if (request.targetVersion && request.targetVersion.trim() !== manifest.version) {
    errors.push(`目标版本不匹配（请求 ${request.targetVersion.trim()}，包清单 ${manifest.version}）`);
  }
  const currentMajor = parseElectronMajor(currentElectronVersion);
  if (currentMajor === null) {
    mode = "win-full";
    errors.push("无法读取当前运行 Electron 主版本号，无法安全执行 win-delta 增量换包");
  } else if (currentMajor !== manifest.expectedElectronMajor) {
    mode = "win-full";
    errors.push(`Electron 主版本 ABI 不匹配（当前 ${currentMajor}，增量包要求 ${manifest.expectedElectronMajor}），请改用 dist:win 全量安装包`);
  }

  const manifestRelSet = new Set(manifest.files.map((f) => f.relPath));
  for (const reqRel of ["resources/app.asar", "resources/app/boot.cjs", "resources/app/package.json"]) {
    if (!manifestRelSet.has(reqRel)) errors.push(`增量包缺少必需文件：${reqRel}`);
  }
  const actualScan = collectResourcesActualFiles(packageDir);
  errors.push(...actualScan.errors);
  for (const actualRel of actualScan.relPaths) {
    if (!manifestRelSet.has(actualRel)) errors.push(`发现未在 delta-manifest.json 登记的越界/多余文件：${actualRel}`);
  }

  let asarEntry: DeltaManifestFile | undefined;
  for (const entry of manifest.files) {
    if (entry.relPath === "resources/app.asar") asarEntry = entry;
    try {
      const bytes = readRawRegularFile(resolveInsideRaw(packageDir, entry.relPath));
      if (bytes.length !== entry.size) errors.push(`文件字节数不匹配：${entry.relPath}（期望 ${entry.size}，实际 ${bytes.length}）`);
      else if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256) errors.push(`文件 SHA-256 校验失败：${entry.relPath}`);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (asarEntry) {
    const asarCheck = verifyAsarIntegrity(path.join(packageDir, "resources", "app.asar"), {
      expectedSize: asarEntry.size, expectedSha256: asarEntry.sha256, requiredEntries: ["package.json", "dist/main/main.cjs"],
    });
    if (!asarCheck.ok) errors.push(`app.asar 结构完整性校验失败：${asarCheck.reason}`);
  }

  return {
    ok: errors.length === 0, mode, targetVersion: manifest.version,
    expectedElectronVersion: manifest.expectedElectronVersion, currentElectronVersion,
    fileCount: manifest.files.length, installDir, errors, warnings,
  };
}

const psSingleQuote = (value: string): string => {
  if (/[\p{Cc}\u2018-\u201B]/u.test(value)) throw new Error("PowerShell 参数含控制字符或智能单引号");
  return `'${value.replaceAll("'", "''")}'`;
};

export function resolveWinUpdaterDir(opts: { updaterDir?: string; dataDir?: string; env?: Record<string, string | undefined> } = {}): string {
  if (opts.updaterDir?.trim()) return path.resolve(opts.updaterDir.trim());
  const localAppData = opts.env?.LOCALAPPDATA?.trim() ?? process.env.LOCALAPPDATA?.trim();
  if (localAppData) return path.join(path.resolve(localAppData), "SynV2", "updater");
  if (opts.dataDir?.trim()) return path.join(path.resolve(opts.dataDir.trim()), "updater");
  return path.join(homedir(), "AppData", "Local", "SynV2", "updater");
}

export function readFailedDeltaBackupId(dataDir: string): string | undefined {
  const file = path.join(dataDir, "upgrade", "desktop-delta-failed.txt");
  try {
    if ((lstatRaw(file)?.size ?? 1000) > 96) return;
    const id = readRawRegularFile(file).toString("utf8").trim();
    return /^pre-delta-fleet-[a-f0-9-]{36}$/i.test(id) ? id : undefined;
  } catch { return; }
}

export function buildWinUpdaterPs1Script(defaults: {
  targetPid?: number; packageDir: string; installDir: string; backupId: string;
  targetVersion: string; dataDir?: string; bootGuardPath?: string; relaunchAfter?: boolean;
}): string {
  const pidDefault = Number.isSafeInteger(defaults.targetPid) && (defaults.targetPid ?? 0) > 0 ? String(defaults.targetPid) : "0";
  const relaunchDefault = defaults.relaunchAfter !== false ? "$true" : "$false";
  return `# Standalone Syn Windows Delta Updater Shim (strictly isolated outside installDir)
param([int]$TargetPid = ${pidDefault}, [string]$PackageDir = ${psSingleQuote(defaults.packageDir)}, [string]$InstallDir = ${psSingleQuote(defaults.installDir)}, [string]$BackupId = ${psSingleQuote(defaults.backupId)}, [string]$TargetVersion = ${psSingleQuote(defaults.targetVersion)}, [string]$DataDir = ${psSingleQuote(defaults.dataDir ?? "")}, [string]$BootGuardPath = ${psSingleQuote(defaults.bootGuardPath ?? "")}, [bool]$Relaunch = ${relaunchDefault}, [switch]$SimulatePostSwapVerifyFailure, [switch]$ConfirmHandoff)
$ErrorActionPreference = "Stop"
function Get-FileDigest([string]$FilePath) { $s = [System.IO.File]::OpenRead($FilePath); try { $h = [System.Security.Cryptography.SHA256]::Create(); try { return @{ sha256 = ([System.BitConverter]::ToString($h.ComputeHash($s))).Replace("-", "").ToLowerInvariant(); size = [int64]$s.Length } } finally { $h.Dispose() } } finally { $s.Close() } }
function Assert-SafeInside([string]$RootDir, [string]$RelPath) {
  $Root = [System.IO.Path]::GetFullPath($RootDir); if ((Get-Item -LiteralPath $Root -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "Symlink root forbidden: $Root" }
  $Norm = $RelPath.Replace('\\', '/'); if ([string]::IsNullOrWhiteSpace($Norm) -or $Norm.StartsWith("/") -or $Norm -match "^[A-Za-z]:") { throw "Unsafe path: $RelPath" }
  foreach ($Seg in $Norm.Split("/")) { if ([string]::IsNullOrWhiteSpace($Seg) -or $Seg -eq "." -or $Seg -eq "..") { throw "Path traversal forbidden: $RelPath" } }
  $Cur = $Root; foreach ($Seg in $Norm.Split("/")) { $Cur = Join-Path $Cur $Seg; if ((Test-Path -LiteralPath $Cur) -and ((Get-Item -LiteralPath $Cur -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw "ReparsePoint forbidden: $Cur" } }
  $Full = [System.IO.Path]::GetFullPath((Join-Path $Root ($Norm.Replace("/", [System.IO.Path]::DirectorySeparatorChar))))
  if ($Full -ne $Root -and -not $Full.StartsWith($Root + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) { throw "Escaped root: $RelPath" }
  return $Full
}
function Test-AsarHeader([string]$AsarPath) {
  $b = [System.IO.File]::ReadAllBytes($AsarPath); if ($b.Length -lt 16) { throw "ASAR header truncated" }
  $sp = [System.BitConverter]::ToUInt32($b, 0); $hs = [System.BitConverter]::ToUInt32($b, 4); $hp = [System.BitConverter]::ToUInt32($b, 8); $sl = [System.BitConverter]::ToUInt32($b, 12)
  if ($sp -ne 4 -or $hs -lt 8 -or (8 + $hs) -gt $b.Length -or $hp -gt ($hs - 4) -or (4 + $sl) -gt $hp -or (16 + $sl) -gt (8 + $hs)) { throw "ASAR pickle invalid" }
  $p = ([System.Text.Encoding]::UTF8.GetString($b, 16, [int]$sl)) | ConvertFrom-Json; if ($null -eq $p.files) { throw "ASAR missing files index" }
}
function Write-Utf8NoBom([string]$TargetPath, [string]$Text) {
  $Parent = Split-Path -Parent $TargetPath; if (-not (Test-Path -LiteralPath $Parent)) { New-Item -ItemType Directory -Path $Parent -Force | Out-Null }
  $Tmp = "$TargetPath.$([System.Guid]::NewGuid().ToString('N').Substring(0, 8)).tmp"
  try {
    [System.IO.File]::WriteAllText($Tmp, $Text, (New-Object System.Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $Tmp -Destination $TargetPath -Force
  } finally {
    if (Test-Path -LiteralPath $Tmp) { Remove-Item -LiteralPath $Tmp -Force -ErrorAction SilentlyContinue }
  }
}
$PkgRoot = [System.IO.Path]::GetFullPath($PackageDir); $InstRoot = [System.IO.Path]::GetFullPath($InstallDir)
if ($InstRoot -match '(?i)poracode' -or $PkgRoot -match '(?i)poracode') { [Console]::Error.WriteLine("Refusing forbidden poracode path: $InstRoot"); exit 1 }
if ($PkgRoot -eq $InstRoot -or $InstRoot.StartsWith($PkgRoot + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) { throw "PackageDir and InstallDir must be disjoint" }
if ((Test-Path -LiteralPath (Join-Path $InstRoot ".git")) -or ((Test-Path -LiteralPath (Join-Path $InstRoot "src\\main\\main.ts")) -and (Test-Path -LiteralPath (Join-Path $InstRoot "package.json")))) { throw "Refusing source/git directory" }
$Manifest = Get-Content -LiteralPath (Join-Path $PkgRoot "delta-manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json
if ($Manifest.schemaVersion -ne 1 -or $Manifest.mode -ne "win-delta" -or @($Manifest.files).Count -eq 0) { throw "Invalid delta-manifest.json" }
foreach ($Entry in @($Manifest.files)) {
  if (-not $Entry.relPath.StartsWith("resources/")) { throw "Manifest entry outside resources/: $($Entry.relPath)" }
  $SrcFile = Assert-SafeInside $PkgRoot $Entry.relPath; $null = Assert-SafeInside $InstRoot $Entry.relPath
  $Info = Get-FileDigest $SrcFile; if ($Info.size -ne [int64]$Entry.size -or $Info.sha256 -ne $Entry.sha256.ToLowerInvariant()) { throw "Pre-swap digest mismatch: $($Entry.relPath)" }
}
$RecoveryDir = Join-Path $InstRoot ".syn-recovery"
$LockDir = Join-Path $InstRoot ".syn-recovery"
[System.IO.Directory]::CreateDirectory($LockDir) | Out-Null
${acquireDesktopLockPs1}
try {
if ($ConfirmHandoff) { [System.IO.File]::Move($PSCommandPath + ".pending", $PSCommandPath + ".ready") }
try {
if ($TargetPid -gt 0) {
  Wait-Process -Id $TargetPid -Timeout 30 -ErrorAction SilentlyContinue
  if (Get-Process -Id $TargetPid -ErrorAction SilentlyContinue) { throw "Desktop is still running, upgrade deferred" }
  Start-Sleep -Milliseconds 250
}
$TargetExe = Assert-SafeInside $InstRoot "syn-v2.exe"; $TargetAsar = Assert-SafeInside $InstRoot "resources/app.asar"; $TargetUnpacked = Assert-SafeInside $InstRoot "resources/app.asar.unpacked"; $TargetBootApp = Assert-SafeInside $InstRoot "resources/app"
$LockFiles = @($TargetExe, $TargetAsar); if (Test-Path -LiteralPath $TargetUnpacked) { Get-ChildItem -LiteralPath $TargetUnpacked -Recurse -File | ForEach-Object { $LockFiles += $_.FullName } }
foreach ($LiveFile in $LockFiles) {
  if (-not (Test-Path -LiteralPath $LiveFile)) { continue }; $Ready = $false
  for ($i = 0; $i -lt 60; $i++) { try { $Fs = [System.IO.File]::Open($LiveFile, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); $Fs.Close(); $Ready = $true; break } catch { Start-Sleep -Milliseconds 250 } }
  if (-not $Ready) { throw "Target file remained locked: $LiveFile" }
}
$RecoveryDir = Join-Path $InstRoot ".syn-recovery"; $BackupDir = Join-Path (Join-Path $RecoveryDir "backups") $BackupId; New-Item -ItemType Directory -Path (Join-Path $BackupDir "resources") -Force | Out-Null
$StatePath = Join-Path $RecoveryDir "desktop-state.json"; $PrevVersion = "baseline"; $ExistingState = $null
if (Test-Path -LiteralPath $StatePath) { try { $ExistingState = Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json; if ($ExistingState.activeVersion) { $PrevVersion = [string]$ExistingState.activeVersion } } catch {} }
$HasExe = Test-Path -LiteralPath $TargetExe; $HasAsar = Test-Path -LiteralPath $TargetAsar; $BackupExeSha = $null; $BackupAsarSha = $null; $BackupAsarValid = $false
if ($HasExe) { $BExe = Join-Path $BackupDir "syn-v2.exe"; Copy-Item -LiteralPath $TargetExe -Destination $BExe -Force; $BackupExeSha = (Get-FileDigest $BExe).sha256 }
if ($HasAsar) { $BAsar = Join-Path $BackupDir "resources\\app.asar"; Copy-Item -LiteralPath $TargetAsar -Destination $BAsar -Force; $BackupAsarSha = (Get-FileDigest $BAsar).sha256; try { Test-AsarHeader $BAsar; $BackupAsarValid = $true } catch {} }
$HasLiveUnpacked = Test-Path -LiteralPath $TargetUnpacked; if ($HasLiveUnpacked) { Copy-Item -LiteralPath $TargetUnpacked -Destination (Join-Path $BackupDir "resources\\app.asar.unpacked") -Recurse -Force }
$HasLiveBootApp = Test-Path -LiteralPath $TargetBootApp; if ($HasLiveBootApp) { Copy-Item -LiteralPath $TargetBootApp -Destination (Join-Path $BackupDir "resources\\app") -Recurse -Force }
$NowIso = [DateTime]::UtcNow.ToString("o")
$BackupRecord = [ordered]@{ backupId = $BackupId; version = $PrevVersion; installDir = ".."; backupDir = "backups/$BackupId"; exeRelPath = "syn-v2.exe"; asarRelPath = "resources/app.asar"; exeSha256 = $BackupExeSha; asarSha256 = $BackupAsarSha; asarValid = [bool]$BackupAsarValid; rollbackEligible = [bool]($HasExe -and $HasAsar -and $BackupExeSha -and $BackupAsarSha -and $BackupAsarValid); createdAt = $NowIso }
if ($HasLiveUnpacked) { $BackupRecord.unpackedRelPath = "resources/app.asar.unpacked" }; if ($HasLiveBootApp) { $BackupRecord.bootAppRelPath = "resources/app" }
Write-Utf8NoBom (Join-Path $BackupDir "backup-manifest.json") ($BackupRecord | ConvertTo-Json -Depth 6)
function Save-DeltaState([bool]$Complete) {
  $NewAsarSha = if ($Complete) { (Get-FileDigest $TargetAsar).sha256 } else { $null }
  $PrevBackups = @()
  $PrevHistory = @()
  if ($ExistingState) {
    if ($ExistingState.backups) { $PrevBackups = @($ExistingState.backups) }
    if ($ExistingState.history) { $PrevHistory = @($ExistingState.history) }
  }
  $NewHistEntry = [PSCustomObject]@{
    action = "apply"; version = $TargetVersion; fromVersion = $PrevVersion; backupId = $BackupId
    ok = $Complete; note = "win-delta handoff"; at = $NowIso
  }
  if ($Complete) { $NewHistEntry | Add-Member -NotePropertyName asarSha256 -NotePropertyValue $NewAsarSha }
  else { $NewHistEntry | Add-Member -NotePropertyName rolledBack -NotePropertyValue $false }
  $RetainedBackups = @(@($PrevBackups) + @([PSCustomObject]$BackupRecord) | Select-Object -Last 5)
  $NextState = [ordered]@{
    schemaVersion = 1; activeVersion = if ($Complete) { $TargetVersion } else { $null }
    previousVersion = $PrevVersion; installDir = ".."; exeRelPath = "syn-v2.exe"; asarRelPath = "resources/app.asar"
    activeExeSha256 = if ($Complete) { $BackupExeSha } else { $null }
    activeAsarSha256 = $NewAsarSha
    lastGoodBackupId = if ($BackupRecord.rollbackEligible) { $BackupId } else { $ExistingState.lastGoodBackupId }
    backups = @($RetainedBackups)
    history = @(@($PrevHistory) + @($NewHistEntry) | Select-Object -Last 50)
    updatedAt = $NowIso
  }
  Write-Utf8NoBom $StatePath ($NextState | ConvertTo-Json -Depth 10)
  return $RetainedBackups
}
$Token = [System.Guid]::NewGuid().ToString("N").Substring(0, 8)
$SrcAsar = Assert-SafeInside $PkgRoot "resources/app.asar"; $SrcUnpacked = Assert-SafeInside $PkgRoot "resources/app.asar.unpacked"; $SrcBootApp = Assert-SafeInside $PkgRoot "resources/app"
$StageAsar = "$TargetAsar.syn-stage-$Token"; $StageUnpacked = "$TargetUnpacked.syn-stage-$Token"; $StageBootApp = "$TargetBootApp.syn-stage-$Token"; $PrevAsar = "$TargetAsar.syn-prev-$Token"; $PrevUnpacked = "$TargetUnpacked.syn-prev-$Token"; $PrevBootApp = "$TargetBootApp.syn-prev-$Token"
$SwappedAsar = $false; $SwappedUnpacked = $false; $SwappedBootApp = $false; $HadAsar = $false; $HadUnpacked = $false; $HadBootApp = $false
try {
  New-Item -ItemType Directory -Path (Split-Path -Parent $TargetAsar) -Force | Out-Null; Copy-Item -LiteralPath $SrcAsar -Destination $StageAsar -Force
  if (Test-Path -LiteralPath $SrcUnpacked) { Copy-Item -LiteralPath $SrcUnpacked -Destination $StageUnpacked -Recurse -Force }; if (Test-Path -LiteralPath $SrcBootApp) { Copy-Item -LiteralPath $SrcBootApp -Destination $StageBootApp -Recurse -Force }
  if (Test-Path -LiteralPath $TargetAsar) { Move-Item -LiteralPath $TargetAsar -Destination $PrevAsar -Force; $HadAsar = $true }; Move-Item -LiteralPath $StageAsar -Destination $TargetAsar -Force; $SwappedAsar = $true
  if (Test-Path -LiteralPath $TargetUnpacked) { Move-Item -LiteralPath $TargetUnpacked -Destination $PrevUnpacked -Force; $HadUnpacked = $true }; if (Test-Path -LiteralPath $StageUnpacked) { Move-Item -LiteralPath $StageUnpacked -Destination $TargetUnpacked -Force }; $SwappedUnpacked = $true
  if (Test-Path -LiteralPath $TargetBootApp) { Move-Item -LiteralPath $TargetBootApp -Destination $PrevBootApp -Force; $HadBootApp = $true }; if (Test-Path -LiteralPath $StageBootApp) { Move-Item -LiteralPath $StageBootApp -Destination $TargetBootApp -Force }; $SwappedBootApp = $true
  if ($SimulatePostSwapVerifyFailure) { [System.IO.File]::WriteAllBytes($TargetAsar, [byte[]](0, 1, 2, 3)) }
  foreach ($Entry in @($Manifest.files)) {
    $LiveEntry = Assert-SafeInside $InstRoot $Entry.relPath; if (-not (Test-Path -LiteralPath $LiveEntry -PathType Leaf)) { throw "Post-swap missing: $($Entry.relPath)" }
    $Check = Get-FileDigest $LiveEntry; if ($Check.size -ne [int64]$Entry.size -or $Check.sha256 -ne $Entry.sha256.ToLowerInvariant()) { throw "Post-swap SHA-256 mismatch: $($Entry.relPath)" }
  }
  Test-AsarHeader $TargetAsar
  $RetainedBackups = @(Save-DeltaState $true)
} catch {
  $Failure = $_
  $Incomplete = @()
  foreach ($Part in @(
    @{ Live=$TargetBootApp; Prev=$PrevBootApp; Had=$HadBootApp; Swapped=$SwappedBootApp }
    @{ Live=$TargetUnpacked; Prev=$PrevUnpacked; Had=$HadUnpacked; Swapped=$SwappedUnpacked }
    @{ Live=$TargetAsar; Prev=$PrevAsar; Had=$HadAsar; Swapped=$SwappedAsar }
  )) {
    try {
      if ($Part.Swapped -and (Test-Path -LiteralPath $Part.Live)) {
        Remove-Item -LiteralPath $Part.Live -Recurse -Force
      }
      if ($Part.Had) { Move-Item -LiteralPath $Part.Prev -Destination $Part.Live -Force }
    } catch { $Incomplete += $Part.Live }
  }
  foreach ($Tmp in @($StageAsar, $StageUnpacked, $StageBootApp)) {
    if (Test-Path -LiteralPath $Tmp) { Remove-Item -LiteralPath $Tmp -Recurse -Force -ErrorAction SilentlyContinue }
  }
  if ($Incomplete.Count) {
    try { Save-DeltaState $false | Out-Null } catch { Write-Warning "Recording incomplete rollback failed: $_" }
    throw "Update failed, rollback incomplete, originals retained: $($Incomplete -join ', '). $Failure"
  }
  throw $Failure
}
} catch {
  $Fatal = $_
  # The main state file itself may be unwritable. Only report a failure
  # for this exact desktop offer and only before successful commit.
  if ($ConfirmHandoff -and $DataDir -and $BackupId -match '^pre-delta-fleet-[a-f0-9-]{36}$') {
    try {
      Write-Utf8NoBom (Join-Path (Join-Path $DataDir "upgrade") "desktop-delta-failed.txt") $BackupId
    } catch { Write-Warning "Unable to record handoff failure: $_" }
  }
  throw $Fatal
}
foreach ($Old in @($PrevAsar, $PrevUnpacked, $PrevBootApp)) { if (Test-Path -LiteralPath $Old) { Remove-Item -LiteralPath $Old -Recurse -Force -ErrorAction SilentlyContinue } }
$KeepBackupIds = @($RetainedBackups | ForEach-Object { if ($_.backupId) { [string]$_.backupId } elseif ($_.backupDir) { Split-Path -Leaf ([string]$_.backupDir) } }) + @($BackupId)
$BackupsRootDir = Join-Path $RecoveryDir "backups"
if (Test-Path -LiteralPath $BackupsRootDir) {
  Get-ChildItem -LiteralPath $BackupsRootDir -Directory -ErrorAction SilentlyContinue | ForEach-Object {
    if ($KeepBackupIds -notcontains $_.Name) { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
  }
}
if ($BootGuardPath -and (Test-Path -LiteralPath $BootGuardPath)) { Write-Utf8NoBom $BootGuardPath ([ordered]@{ schemaVersion = 1; inFlightBootAt = $null; uncleanBootTimestamps = @(); lastHealthyAt = $NowIso; lastSafeModeAt = $null; lastSafeModeReason = $null } | ConvertTo-Json -Depth 4) }
} finally {
${releaseDesktopLockPs1}
}
$Relaunch = $Relaunch -and ((Get-Process -Id $PID).SessionId -gt 0)
if ($Relaunch -and (Test-Path -LiteralPath $TargetExe -PathType Leaf)) { Start-Process -FilePath $TargetExe -WorkingDirectory $InstRoot }
Write-Output (@{ ok = $true; version = $TargetVersion; backupId = $BackupId; verifiedFiles = @($Manifest.files).Count; relaunched = [bool]$Relaunch } | ConvertTo-Json -Compress)
`;
}

export function prepareWinUpdaterHandoff(
  request: WinUpdaterHandoffRequest,
  opts: WinUpdaterHandoffOptions = {},
): { ok: boolean; precheck: WinUpdaterPrecheckResult; scriptPath?: string; backupId?: string; installDir?: string; args?: string[]; error?: string } {
  const precheck = precheckWinDeltaPackage(request, opts);
  if (!precheck.ok) return { ok: false, precheck, installDir: precheck.installDir, error: precheck.errors.join("；") };

  const updaterDir = resolveWinUpdaterDir({ updaterDir: opts.updaterDir, dataDir: opts.dataDir, env: opts.env });
  if (containsForbiddenHostName(updaterDir)) {
    return { ok: false, precheck, installDir: precheck.installDir, error: "updaterDir 路径包含禁用宿主标识" };
  }
  if (pathsOverlap(updaterDir, precheck.installDir) || pathsOverlap(updaterDir, path.resolve(request.packageDir))) {
    return { ok: false, precheck, installDir: precheck.installDir, error: "updaterDir 必须与 installDir / packageDir 完全隔离" };
  }

  const rfs = getDesktopRawFs();
  const jobId = randomUUID().replaceAll("-", "").slice(0, 12);
  const safeVer = precheck.targetVersion.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 24) || "delta";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  if (request.fleetJobId !== undefined && !/^fleet-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(request.fleetJobId))
    return { ok: false, precheck, installDir: precheck.installDir, error: "升级任务编号不匹配" };
  const backupId = request.fleetJobId ? `pre-delta-${request.fleetJobId}` : `pre-delta-${safeVer}-${stamp}-${jobId.slice(0, 6)}`.slice(0, 96);

  if (opts.dataDir && lstatRaw(precheck.installDir)?.isDirectory()) {
    try {
      const recDir = desktopInstallRecoveryDir(precheck.installDir);
      writeDesktopRecoveryLauncher(opts.dataDir, { recoveryDir: recDir, portable: true });
      const cur = readDesktopUpgradeState(opts.dataDir, { installDir: precheck.installDir });
      const mirrorStatePath = path.join(recDir, "desktop-state.json");
      if (cur.source !== "install_mirror" && !lstatRaw(mirrorStatePath)) {
        const seed: DesktopUpgradeState = {
          schemaVersion: 1, activeVersion: cur.activeVersion, previousVersion: cur.previousVersion, installDir: "..",
          exeRelPath: cur.exeRelPath ?? "syn-v2.exe", asarRelPath: cur.asarRelPath ?? "resources/app.asar",
          activeExeSha256: cur.activeExeSha256, activeAsarSha256: cur.activeAsarSha256,
          lastGoodBackupId: cur.lastGoodBackupId, backups: [], history: cur.history, updatedAt: new Date(0).toISOString(),
        };
        rfs.writeFileSync(mirrorStatePath, JSON.stringify(seed, null, 2) + "\n", { mode: 0o600 });
      }
    } catch { /* Non-fatal if installDir mirror cannot be pre-seeded before handoff */ }
  }
  const scriptPath = path.join(updaterDir, `syn-win-updater-${jobId}.ps1`);
  const scriptContent = buildWinUpdaterPs1Script({
    targetPid: opts.targetPid ?? process.pid, packageDir: path.resolve(request.packageDir), installDir: precheck.installDir,
    backupId, targetVersion: precheck.targetVersion, dataDir: opts.dataDir ? path.resolve(opts.dataDir) : "",
    bootGuardPath: opts.dataDir ? bootGuardPath(opts.dataDir) : "", relaunchAfter: request.relaunchAfter !== false,
  });
  rfs.mkdirSync(updaterDir, { recursive: true, mode: 0o700 });
  const tmpScript = `${scriptPath}.${jobId}.tmp`;
  rfs.writeFileSync(tmpScript, scriptContent, { mode: 0o600, flag: "wx" });
  rfs.renameSync(tmpScript, scriptPath);
  return {
    ok: true, precheck, scriptPath, backupId, installDir: precheck.installDir,
    args: ["-NoProfile", "-InputFormat", "None", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
  };
}

export function registerWinUpdaterHandoffIpc(deps: WinUpdaterHandoffIpcDeps): void {
  const platform = deps.platform ?? process.platform;
  const spawnImpl = deps.spawnDetached ?? spawn;
  const quitDelayMs = deps.quitDelayMs ?? 120;
  const resolveOpts = (): WinUpdaterHandoffOptions => ({
    dataDir: deps.dataDir, updaterDir: deps.updaterDir, defaultInstallDir: deps.getInstallDir?.() ?? undefined,
    currentElectronVersion: deps.getCurrentElectronVersion?.() ?? process.versions?.electron,
    targetPid: deps.getCurrentPid?.() ?? process.pid, platform,
  });

  deps.ipcMain.removeHandler?.("syn:win-updater-precheck");
  deps.ipcMain.handle("syn:win-updater-precheck", (event, rawReq: unknown) => {
    deps.trusted(event);
    const req = (rawReq && typeof rawReq === "object" && !Array.isArray(rawReq) ? rawReq : {}) as WinUpdaterPrecheckRequest;
    return precheckWinDeltaPackage(req, resolveOpts());
  });

  deps.ipcMain.removeHandler?.("syn:win-updater-handoff");
  deps.ipcMain.handle("syn:win-updater-handoff", async (event, rawReq: unknown): Promise<WinUpdaterHandoffResult> => {
    deps.trusted(event);
    const req = (rawReq && typeof rawReq === "object" && !Array.isArray(rawReq) ? rawReq : {}) as WinUpdaterHandoffRequest;
    const plan = prepareWinUpdaterHandoff(req, resolveOpts());
    if (!plan.ok || !plan.scriptPath || !plan.args) return { ok: false, installDir: plan.installDir, willQuit: false, error: plan.error ?? "预检失败" };
    if (req.dryRun) return { ok: true, scriptPath: plan.scriptPath, backupId: plan.backupId, installDir: plan.installDir, willQuit: false };
    if (platform !== "win32" && !deps.spawnDetached) {
      return { ok: false, scriptPath: plan.scriptPath, backupId: plan.backupId, installDir: plan.installDir, willQuit: false, error: "仅支持在 Windows (win32) 平台拉起静默更新垫片" };
    }
    const pending = plan.scriptPath + ".pending";
    const ready = plan.scriptPath + ".ready";
    try {
      // Detached PowerShell may exit 0 before running -File. A non-detached child
      // dies with Electron. Only pass fixed arguments and a generated basename to cmd.
      const system = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32");
      const args = ["/d", "/s", "/c", path.win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
        ...plan.args.slice(0, -1), path.basename(plan.scriptPath), "-ConfirmHandoff"];
      fs.writeFileSync(pending, "", { flag: "wx", mode: 0o600 });
      const child = spawnImpl(path.win32.join(system, "cmd.exe"), args, {
        cwd: path.dirname(plan.scriptPath), detached: true, stdio: "ignore", windowsHide: true,
      });
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 15_000;
        const done = (err?: Error) => {
          clearInterval(timer);
          if (err) reject(err);
          else resolve();
        };
        // The script claims our marker only after validating the package. Removing
        // the unclaimed file on timeout also prevents a late, unannounced switch.
        const timer = setInterval(() => {
          if (fs.existsSync(ready)) done();
          else if (Date.now() >= deadline) done(new Error("更新程序尚未确认接手，已取消本次切换"));
        }, 50);
        child.once("error", done);
        child.once("exit", () => done(new Error("更新程序在确认接手前退出，请检查安装包")));
      });
      child.unref();
    } catch (err) {
      return { ok: false, scriptPath: plan.scriptPath, backupId: plan.backupId, installDir: plan.installDir, willQuit: false, error: `拉起 powershell.exe 失败：${err instanceof Error ? err.message : String(err)}` };
    } finally {
      fs.rmSync(pending, { force: true });
      fs.rmSync(ready, { force: true });
    }
    setTimeout(() => deps.appQuit?.(), quitDelayMs);
    return { ok: true, scriptPath: plan.scriptPath, backupId: plan.backupId, installDir: plan.installDir, willQuit: true };
  });
}
