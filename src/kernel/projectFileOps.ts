import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ProjectFileMutateRequest, ProjectFileMutateResponse } from "../shared/contracts/projectFiles";
import { defaultDataDir } from "./config";
import { httpError } from "./db";
import { inside } from "./filePreview";
import { isSensitivePath, localUserRoots } from "./nodeFileLocator";

const execFileDefault = promisify(execFile);
export const MAX_PASTE_TOTAL_BYTES = 256 * 1024 * 1024;
export const MAX_PASTE_ENTRY_COUNT = 2_000;

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { windowsHide?: boolean; timeout?: number; env?: NodeJS.ProcessEnv; encoding?: BufferEncoding },
) => Promise<{ stdout: string; stderr: string }>;

export interface ProjectFileOpsDeps {
  platform?: NodeJS.Platform;
  homeDir?: string;
  xdgDataHome?: string;
  darwinTrashDir?: string;
  isWsl?: boolean;
  wslDistroName?: string;
  execFileFn?: ExecFileFn;
  now?: () => Date;
  dataDir?: string;
  kbDir?: string | null;
  allowedSourceRoots?: readonly string[];
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

function assertProjectRoot(rootDir: string): string {
  if (!rootDir || !fs.existsSync(rootDir)) {
    throw httpError(404, "Project directory missing");
  }
  const rootReal = fs.realpathSync(rootDir);
  if (!fs.statSync(rootReal).isDirectory()) {
    throw httpError(400, "Expected project directory");
  }
  return rootReal;
}

function parseRelativeSegments(raw: string, allowRoot: boolean): string[] {
  if (
    typeof raw !== "string" ||
    raw.includes("\0") ||
    raw.startsWith("/") ||
    raw.startsWith("\\") ||
    path.isAbsolute(raw) ||
    path.win32.isAbsolute(raw)
  ) {
    throw httpError(403, "Outside project");
  }
  const rawParts = raw.length > 0 ? raw.split(/[\\/]/) : [];
  if (rawParts.includes("..")) {
    throw httpError(403, "Outside project");
  }
  const segments = rawParts.filter((s) => s.length > 0 && s !== ".");
  if (!allowRoot && segments.length === 0) {
    throw httpError(403, "不能操作项目根目录");
  }
  if (segments.includes(".git")) {
    throw httpError(403, "不能操作 .git 目录");
  }
  return segments;
}

function assertSingleEntryName(rawName: string, platform: NodeJS.Platform = process.platform): string {
  if (
    typeof rawName !== "string" ||
    rawName.length === 0 ||
    rawName.trim().length === 0 ||
    rawName === "." ||
    rawName === ".." ||
    /[\\/\0]/.test(rawName) ||
    /[\u0000-\u001f\u007f]/.test(rawName) ||
    (platform === "win32" && /[. ]$/.test(rawName))
  ) {
    throw httpError(400, "名称不合法");
  }
  if (rawName === ".git") {
    throw httpError(403, "不能操作 .git 目录");
  }
  return rawName;
}

function resolveDirInsideRoot(rootReal: string, dirRelPath: string): { dirReal: string; cleanDirRel: string } {
  const segments = parseRelativeSegments(dirRelPath, true);
  const cleanDirRel = segments.join("/");
  const candidate = cleanDirRel ? path.join(rootReal, ...segments) : rootReal;
  const st = fs.statSync(candidate, { throwIfNoEntry: false });
  if (!st) {
    throw httpError(404, "目标目录不存在");
  }
  if (!st.isDirectory()) {
    throw httpError(400, "目标路径不是文件夹");
  }
  const dirReal = fs.realpathSync(candidate);
  if (!inside(rootReal, dirReal)) {
    throw httpError(403, "Outside project");
  }
  return { dirReal, cleanDirRel };
}

function resolveTargetInsideRoot(rootReal: string, relPath: string): {
  cleanRel: string;
  parentReal: string;
  targetPath: string;
  lstat: fs.Stats;
} {
  const segments = parseRelativeSegments(relPath, false);
  const cleanRel = segments.join("/");
  const candidate = path.join(rootReal, ...segments);
  const parentCandidate = path.dirname(candidate);
  const parentSt = fs.statSync(parentCandidate, { throwIfNoEntry: false });
  if (!parentSt || !parentSt.isDirectory()) {
    throw httpError(404, "父目录不存在");
  }
  const parentReal = fs.realpathSync(parentCandidate);
  if (!inside(rootReal, parentReal)) {
    throw httpError(403, "Outside project");
  }
  const targetPath = path.join(parentReal, segments[segments.length - 1]!);
  if (targetPath === rootReal) {
    throw httpError(403, "不能操作项目根目录");
  }
  const lstat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!lstat) {
    throw httpError(404, "目标文件或文件夹不存在");
  }
  if (lstat.isSymbolicLink()) {
    try {
      const targetReal = fs.realpathSync(targetPath);
      if (!inside(rootReal, targetReal)) {
        throw httpError(403, "Outside project");
      }
    } catch (err) {
      if ((err as { status?: number })?.status === 403) throw err;
      const linkTarget = path.resolve(parentReal, fs.readlinkSync(targetPath));
      if (!inside(rootReal, linkTarget)) {
        throw httpError(403, "Outside project");
      }
    }
  } else {
    const targetReal = fs.realpathSync(targetPath);
    if (!inside(rootReal, targetReal)) {
      throw httpError(403, "Outside project");
    }
  }
  return { cleanRel, parentReal, targetPath, lstat };
}

function detectIsWsl(deps?: ProjectFileOpsDeps): boolean {
  if (deps?.isWsl !== undefined) return deps.isWsl;
  if ((deps?.platform ?? process.platform) !== "linux") return false;
  return Boolean(process.env.WSL_DISTRO_NAME || /microsoft/i.test(os.release()));
}

function encodeXdgTrashPath(absPath: string): string {
  return absPath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function formatTrashDeletionDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

function pickUniqueTrashName(baseName: string, existsFn: (candidate: string) => boolean, isDir: boolean, stamp: string): string {
  if (!existsFn(baseName)) return baseName;
  const dot = isDir ? -1 : baseName.lastIndexOf(".");
  const hasExt = dot > 0 && dot < baseName.length - 1;
  const stem = hasExt ? baseName.slice(0, dot) : baseName;
  const ext = hasExt ? baseName.slice(dot) : "";
  for (let n = 1; n < 10_000; n++) {
    const suffix = n === 1 ? ` ${stamp}` : ` ${stamp}-${n}`;
    const candidate = `${stem}${suffix}${ext}`;
    if (!existsFn(candidate)) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

async function tryMoveToOsTrash(targetPath: string, isDir: boolean, deps?: ProjectFileOpsDeps): Promise<boolean> {
  const platform = deps?.platform ?? process.platform;
  const homeDir = deps?.homeDir ?? os.homedir();
  const execFn = deps?.execFileFn ?? ((file, args, options) => execFileDefault(file, [...args], options));
  const nowDate = (deps?.now ?? (() => new Date()))();

  if (platform === "win32") {
    const ps =
      "$ErrorActionPreference='Stop'; Add-Type -AssemblyName Microsoft.VisualBasic; " +
      "$p=$env:SYN_TRASH_TARGET; " +
      "if (Test-Path -LiteralPath $p -PathType Container) { " +
      "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p,'OnlyErrorDialogs','SendToRecycleBin') " +
      "} else { " +
      "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p,'OnlyErrorDialogs','SendToRecycleBin') }";
    try {
      await execFn("powershell.exe", ["-InputFormat", "None", "-NonInteractive", "-NoProfile", "-Command", ps], {
        windowsHide: true,
        timeout: 15_000,
        encoding: "utf8",
        env: { ...process.env, SYN_TRASH_TARGET: targetPath },
      });
      return !fs.lstatSync(targetPath, { throwIfNoEntry: false });
    } catch (err) {
      void err;
      return false;
    }
  }

  if (platform === "darwin") {
    const trashDir = deps?.darwinTrashDir ?? path.join(homeDir, ".Trash");
    try {
      fs.mkdirSync(trashDir, { recursive: true });
      const trashSt = fs.statSync(trashDir);
      const parentSt = fs.statSync(path.dirname(targetPath));
      if (trashSt.dev !== parentSt.dev) return false;
      const stamp = formatTrashDeletionDate(nowDate).replace(/:/g, ".");
      const destName = pickUniqueTrashName(
        path.basename(targetPath),
        (cand) => Boolean(fs.lstatSync(path.join(trashDir, cand), { throwIfNoEntry: false })),
        isDir,
        stamp,
      );
      fs.renameSync(targetPath, path.join(trashDir, destName));
      return true;
    } catch (err) {
      void err;
      return false;
    }
  }

  if (platform === "linux") {
    const isWsl = detectIsWsl(deps);
    if (isWsl && /^\/mnt\/[a-z](?:\/|$)/i.test(targetPath)) {
      return false;
    }

    const xdgDataHome = deps?.xdgDataHome ?? (process.env.XDG_DATA_HOME?.trim() || path.join(homeDir, ".local", "share"));
    const trashBase = path.join(xdgDataHome, "Trash");
    const filesDir = path.join(trashBase, "files");
    const infoDir = path.join(trashBase, "info");

    try {
      const env = deps?.xdgDataHome ? { ...process.env, XDG_DATA_HOME: xdgDataHome } : process.env;
      await execFn("gio", ["trash", "--", targetPath], { timeout: 5_000, encoding: "utf8", env });
      if (!fs.lstatSync(targetPath, { throwIfNoEntry: false })) {
        return true;
      }
    } catch (err) {
      void err;
    }

    let infoPath: string | undefined;
    try {
      fs.mkdirSync(filesDir, { recursive: true });
      fs.mkdirSync(infoDir, { recursive: true });
      const filesSt = fs.statSync(filesDir);
      const parentSt = fs.statSync(path.dirname(targetPath));
      if (filesSt.dev !== parentSt.dev) {
        return false;
      }
      const stamp = formatTrashDeletionDate(nowDate).replace(/:/g, "");
      const trashName = pickUniqueTrashName(
        path.basename(targetPath),
        (cand) =>
          Boolean(
            fs.lstatSync(path.join(filesDir, cand), { throwIfNoEntry: false }) ||
              fs.lstatSync(path.join(infoDir, `${cand}.trashinfo`), { throwIfNoEntry: false }),
          ),
        isDir,
        stamp,
      );
      infoPath = path.join(infoDir, `${trashName}.trashinfo`);
      const infoContent =
        `[Trash Info]\nPath=${encodeXdgTrashPath(targetPath)}\nDeletionDate=${formatTrashDeletionDate(nowDate)}\n`;
      fs.writeFileSync(infoPath, infoContent, { flag: "wx", mode: 0o600 });
      fs.renameSync(targetPath, path.join(filesDir, trashName));
      return true;
    } catch (err) {
      void err;
      if (infoPath) {
        try {
          fs.rmSync(infoPath, { force: true });
        } catch (cleanupErr) {
          void cleanupErr;
        }
      }
      return false;
    }
  }

  return false;
}

export function normalizePasteSourcePath(rawSource: string, deps?: ProjectFileOpsDeps): string {
  const trimmed = rawSource.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw httpError(400, "无效的源文件路径");
  }
  const platform = deps?.platform ?? process.platform;
  if (platform === "linux") {
    const winDrive = /^([A-Za-z]):[\\/](.*)$/.exec(trimmed);
    if (winDrive) {
      const drive = winDrive[1]!.toLowerCase();
      const rest = winDrive[2]!.replace(/\\/g, "/").replace(/^\/+/, "");
      return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
    }
    const wslUnc = /^(?:\\\\|\/\/)(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/i.exec(trimmed);
    if (wslUnc) {
      const distro = wslUnc[1]!;
      const currentDistro = deps?.wslDistroName ?? process.env.WSL_DISTRO_NAME;
      if (currentDistro && distro.toLowerCase() !== currentDistro.toLowerCase()) {
        throw httpError(404, `找不到要粘贴的源文件：${rawSource}`);
      }
      const rest = (wslUnc[2] ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
      return rest ? `/${rest}` : "/";
    }
  }
  return path.normalize(trimmed);
}

function pickConflictFreePasteName(targetDirReal: string, baseName: string, isDir: boolean): string {
  const exists = (name: string) => Boolean(fs.lstatSync(path.join(targetDirReal, name), { throwIfNoEntry: false }));
  if (!exists(baseName)) return baseName;
  const dot = isDir ? -1 : baseName.lastIndexOf(".");
  const hasExt = dot > 0 && dot < baseName.length - 1;
  const stem = hasExt ? baseName.slice(0, dot) : baseName;
  const ext = hasExt ? baseName.slice(dot) : "";
  const firstCandidate = `${stem} (副本)${ext}`;
  if (!exists(firstCandidate)) return firstCandidate;
  for (let n = 2; n < 10_000; n++) {
    const candidate = `${stem} (副本 ${n})${ext}`;
    if (!exists(candidate)) return candidate;
  }
  return `${stem} (副本 ${Date.now()})${ext}`;
}

function assertNotSensitiveOp(
  dataCtx: { dir: string; memory?: { kbDir?: string | null } },
  targetPath: string,
  allowedRoot?: string,
  label = "目标路径",
) {
  if (isSensitivePath(dataCtx, targetPath, allowedRoot, { projectScoped: false })) {
    throw httpError(403, `出于安全考虑，不能操作敏感文件或凭据（${label}）`);
  }
}

function collectRealRoots(candidates: readonly string[]): string[] {
  const roots = new Set<string>();
  for (const raw of candidates) {
    if (!raw) continue;
    try {
      const real = fs.realpathSync(raw);
      if (fs.statSync(real).isDirectory()) roots.add(real);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES" && code !== "EPERM") {
        console.warn("[projectFileOps] skipped unreadable paste root:", raw, err);
      }
    }
  }
  return [...roots];
}

function validatePasteTree(
  dataCtx: { dir: string; memory?: { kbDir?: string | null } },
  entryPath: string,
  matchedRoot: string,
  stats: { count: number; bytes: number; visited: Set<string> },
) {
  const lst = fs.lstatSync(entryPath);
  let targetReal: string;
  if (lst.isSymbolicLink()) {
    try {
      targetReal = fs.realpathSync(entryPath);
    } catch {
      throw httpError(403, "粘贴内容包含无法解析的符号链接");
    }
    if (!inside(matchedRoot, targetReal)) {
      throw httpError(403, "粘贴内容包含越界符号链接");
    }
    assertNotSensitiveOp(dataCtx, targetReal, matchedRoot, path.basename(entryPath));
    return;
  }
  targetReal = fs.realpathSync(entryPath);
  if (!inside(matchedRoot, targetReal)) {
    throw httpError(403, "粘贴内容超出允许目录范围");
  }
  assertNotSensitiveOp(dataCtx, targetReal, matchedRoot, path.basename(entryPath));
  const st = fs.statSync(targetReal);
  stats.count += 1;
  if (stats.count > MAX_PASTE_ENTRY_COUNT) {
    throw httpError(413, `粘贴内容超过文件数上限（${MAX_PASTE_ENTRY_COUNT}）`);
  }
  if (st.isFile()) {
    stats.bytes += st.size;
    if (stats.bytes > MAX_PASTE_TOTAL_BYTES) {
      throw httpError(413, "粘贴内容超过总大小上限（256 MiB）");
    }
    return;
  }
  if (!st.isDirectory()) {
    throw httpError(400, `不支持粘贴该类型条目：${path.basename(entryPath)}`);
  }
  if (stats.visited.has(targetReal)) return;
  stats.visited.add(targetReal);
  for (const child of fs.readdirSync(targetReal, { withFileTypes: true })) {
    if (child.name === ".git") {
      throw httpError(403, "粘贴内容不允许包含 .git 目录");
    }
    validatePasteTree(dataCtx, path.join(targetReal, child.name), matchedRoot, stats);
  }
}

export async function mutateProjectFile(
  rootDir: string,
  req: ProjectFileMutateRequest,
  deps?: ProjectFileOpsDeps,
): Promise<ProjectFileMutateResponse> {
  const rootReal = assertProjectRoot(rootDir);
  const platform = deps?.platform ?? process.platform;
  const dataCtx = { dir: deps?.dataDir ?? defaultDataDir(), ...(deps?.kbDir !== undefined ? { memory: { kbDir: deps.kbDir } } : {}) };

  if (req.op === "create_file") {
    const { dirReal, cleanDirRel } = resolveDirInsideRoot(rootReal, req.dirRelPath);
    const name = assertSingleEntryName(req.name, platform);
    const targetPath = path.join(dirReal, name);
    if (path.dirname(targetPath) !== dirReal) {
      throw httpError(400, "名称不合法");
    }
    assertNotSensitiveOp(dataCtx, targetPath, rootReal, name);
    try {
      fs.writeFileSync(targetPath, "", { flag: "wx" });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        throw httpError(409, `文件「${name}」已存在`);
      }
      throw httpError(400, err instanceof Error ? err.message : "创建文件失败");
    }
    const relPath = cleanDirRel ? `${cleanDirRel}/${name}` : name;
    return {
      ok: true,
      op: "create_file",
      relPath,
      absPath: fs.realpathSync(targetPath),
    };
  }

  if (req.op === "create_dir") {
    const { dirReal, cleanDirRel } = resolveDirInsideRoot(rootReal, req.dirRelPath);
    const name = assertSingleEntryName(req.name, platform);
    const targetPath = path.join(dirReal, name);
    if (path.dirname(targetPath) !== dirReal) {
      throw httpError(400, "名称不合法");
    }
    assertNotSensitiveOp(dataCtx, targetPath, rootReal, name);
    if (fs.lstatSync(targetPath, { throwIfNoEntry: false })) {
      throw httpError(409, `文件夹「${name}」已存在`);
    }
    try {
      fs.mkdirSync(targetPath, { recursive: false });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        throw httpError(409, `文件夹「${name}」已存在`);
      }
      throw httpError(400, err instanceof Error ? err.message : "创建文件夹失败");
    }
    const relPath = cleanDirRel ? `${cleanDirRel}/${name}` : name;
    return {
      ok: true,
      op: "create_dir",
      relPath,
      absPath: fs.realpathSync(targetPath),
    };
  }

  if (req.op === "rename") {
    const { parentReal, targetPath, lstat } = resolveTargetInsideRoot(rootReal, req.relPath);
    assertNotSensitiveOp(dataCtx, targetPath, rootReal, req.relPath);
    const newName = assertSingleEntryName(req.newName, platform);
    const nextPath = path.join(parentReal, newName);
    if (path.dirname(nextPath) !== parentReal) {
      throw httpError(400, "名称不合法");
    }
    assertNotSensitiveOp(dataCtx, nextPath, rootReal, newName);
    const parentRel = toPosix(path.relative(rootReal, parentReal));
    const nextRelPath = parentRel ? `${parentRel}/${newName}` : newName;

    if (nextPath !== targetPath) {
      const existing = fs.lstatSync(nextPath, { throwIfNoEntry: false });
      if (existing) {
        const isCaseOnly = newName.toLowerCase() === path.basename(targetPath).toLowerCase();
        const sameInode = existing.dev === lstat.dev && existing.ino === lstat.ino && lstat.ino !== 0;
        if (!(isCaseOnly && sameInode)) {
          throw httpError(409, `「${newName}」已存在`);
        }
      }
      fs.renameSync(targetPath, nextPath);
    }

    const nextAbsPath = lstat.isSymbolicLink() ? nextPath : fs.realpathSync(nextPath);
    return {
      ok: true,
      op: "rename",
      relPath: nextRelPath,
      absPath: nextAbsPath,
    };
  }

  if (req.op === "trash") {
    const { cleanRel, targetPath, lstat } = resolveTargetInsideRoot(rootReal, req.relPath);
    assertNotSensitiveOp(dataCtx, targetPath, rootReal, cleanRel);
    const trashed = await tryMoveToOsTrash(targetPath, lstat.isDirectory(), deps);
    if (trashed) {
      return {
        ok: true,
        op: "trash",
        relPath: cleanRel,
        trashedVia: "os_trash",
      };
    }
    if (req.allowPermanent !== true) {
      return {
        ok: false,
        op: "trash",
        relPath: cleanRel,
        requiresPermanentConfirm: true,
        reason: "当前位置不支持移入回收站，确认后将永久删除且不可恢复",
      };
    }
    fs.rmSync(targetPath, { recursive: true, force: false });
    return {
      ok: true,
      op: "trash",
      relPath: cleanRel,
      trashedVia: "permanent",
    };
  }

  // req.op === "paste"
  const { dirReal: targetDirReal, cleanDirRel } = resolveDirInsideRoot(rootReal, req.targetDirRelPath);
  assertNotSensitiveOp(dataCtx, targetDirReal, rootReal, cleanDirRel || "/");
  const allowedSourceRoots = collectRealRoots([
    rootReal,
    ...(deps?.allowedSourceRoots ?? localUserRoots()),
  ]);
  const pasteStats = { count: 0, bytes: 0, visited: new Set<string>() };
  const resolvedSources = req.sourceAbsPaths.map((rawSrc) => {
    const normalized = normalizePasteSourcePath(rawSrc, deps);
    if (!path.isAbsolute(normalized)) {
      throw httpError(400, `无效的源文件路径：${rawSrc}`);
    }
    const lstat = fs.lstatSync(normalized, { throwIfNoEntry: false });
    if (!lstat) {
      throw httpError(404, `找不到要粘贴的源文件：${rawSrc}`);
    }
    let srcReal: string;
    let srcStat: fs.Stats;
    try {
      srcReal = fs.realpathSync(normalized);
      srcStat = fs.statSync(srcReal);
    } catch (err) {
      throw httpError(400, err instanceof Error ? `无法读取源文件：${err.message}` : "无法读取源文件");
    }
    const matchedRoot = allowedSourceRoots.find((allowed) => inside(allowed, srcReal));
    if (!matchedRoot) {
      throw httpError(403, `粘贴来源不在允许的目录白名单内：${rawSrc}`);
    }
    assertNotSensitiveOp(dataCtx, normalized, matchedRoot, rawSrc);
    assertNotSensitiveOp(dataCtx, srcReal, matchedRoot, rawSrc);
    if (!srcStat.isFile() && !srcStat.isDirectory()) {
      throw httpError(400, `不支持粘贴该类型条目：${rawSrc}`);
    }
    if (srcStat.isDirectory() && inside(srcReal, targetDirReal)) {
      throw httpError(400, "不能将文件夹粘贴到其自身或子文件夹中");
    }
    const baseName = path.basename(normalized);
    if (!baseName || baseName === "." || baseName === "..") {
      throw httpError(400, `无效的源文件路径：${rawSrc}`);
    }
    if (baseName === ".git") {
      throw httpError(403, "不能操作 .git 目录");
    }
    validatePasteTree(dataCtx, srcReal, matchedRoot, pasteStats);
    return { srcReal, isDir: srcStat.isDirectory(), baseName };
  });

  const relPaths: string[] = [];
  for (const item of resolvedSources) {
    const destName = pickConflictFreePasteName(targetDirReal, item.baseName, item.isDir);
    const destPath = path.join(targetDirReal, destName);
    assertNotSensitiveOp(dataCtx, destPath, rootReal, destName);
    await fs.promises.cp(item.srcReal, destPath, {
      recursive: item.isDir,
      errorOnExist: true,
      force: false,
      dereference: false,
    });
    relPaths.push(cleanDirRel ? `${cleanDirRel}/${destName}` : destName);
  }

  return {
    ok: true,
    op: "paste",
    relPaths,
    relPath: relPaths[0],
  };
}
