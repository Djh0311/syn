import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export interface LegacyDistillMigrationOptions {
  kbDir: string;
  dataDir: string;
  backupDir: string;
  dryRun?: boolean;
}

export interface LegacyDistillMigrationResult {
  dryRun: boolean;
  kbDir: string;
  dataDir: string;
  backupDir: string;
  distillDir: string;
  scanned: number;
  migrated: Array<{ source: string; target: string; backup: string }>;
  skipped: Array<{ path: string; reason: string }>;
}

function ensurePrivateDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error("Unsafe private migration directory");
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* best-effort on platforms without POSIX chmod */
  }
}

function writePrivateFileAtomic(target: string, content: Buffer) {
  const tmp = path.join(path.dirname(target), `.migration-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { flag: "wx", mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function sameFileBytes(file: string, expected: Buffer): boolean {
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    return !!stat?.isFile() && !stat.isSymbolicLink() && fs.readFileSync(file).equals(expected);
  } catch {
    return false;
  }
}

function isLegacyDistillMarkdown(content: Buffer): boolean {
  const head = content.subarray(0, 4096).toString("utf8");
  return /^#\s+对话沉淀(?:\s|$)/m.test(head);
}

function gitTrackedPath(kbDir: string, file: string): boolean {
  try {
    const root = spawnSync("git", ["-C", kbDir, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
    if (root.error || root.signal) return true;
    if (root.status !== 0) return false;
    const repoRoot = fs.realpathSync(root.stdout.trim());
    const realFile = fs.realpathSync(file);
    const rel = path.relative(repoRoot, realFile).split(path.sep).join("/");
    if (!rel || rel.startsWith("..")) return false;
    const check = spawnSync("git", ["-C", repoRoot, "ls-files", "--error-unmatch", "--", rel], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
    if (check.error || check.signal) return true;
    return check.status !== 1;
  } catch {
    return fs.existsSync(path.join(kbDir, ".git"));
  }
}

/**
 * One-shot migration for pre-v0.2.5 untracked `kbDir/沉淀/*.md` conversation
 * distill files.  It never follows symlinks, never touches non-distill notes,
 * writes a byte-verified backup first, and only then installs the file in the
 * private local distill store and removes the legacy source.
 */
export function migrateLegacyDistillFiles(options: LegacyDistillMigrationOptions): LegacyDistillMigrationResult {
  const dryRun = options.dryRun === true;
  const kbDir = path.resolve(options.kbDir);
  const dataDir = path.resolve(options.dataDir);
  const backupDir = path.resolve(options.backupDir);
  const kbStat = fs.lstatSync(kbDir, { throwIfNoEntry: false });
  if (!kbStat?.isDirectory() || kbStat.isSymbolicLink()) throw Error("kbDir must be a real directory");
  const legacyDir = path.join(kbDir, "沉淀");
  const distillDir = path.join(dataDir, "modules", "memory", "distill");
  const result: LegacyDistillMigrationResult = {
    dryRun,
    kbDir,
    dataDir,
    backupDir,
    distillDir,
    scanned: 0,
    migrated: [],
    skipped: [],
  };
  if (!fs.lstatSync(legacyDir, { throwIfNoEntry: false })?.isDirectory()) return result;
  if (!dryRun) {
    ensurePrivateDir(path.join(dataDir, "modules"));
    ensurePrivateDir(path.join(dataDir, "modules", "memory"));
    ensurePrivateDir(distillDir);
    ensurePrivateDir(backupDir);
  }

  for (const entry of fs.readdirSync(legacyDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "zh"))) {
    if (!entry.name.endsWith(".md")) continue;
    result.scanned++;
    const source = path.join(legacyDir, entry.name);
    const stat = fs.lstatSync(source, { throwIfNoEntry: false });
    if (!stat || entry.isSymbolicLink() || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
      result.skipped.push({ path: source, reason: "不是普通文件或是符号链接，未迁移" });
      continue;
    }
    let content: Buffer;
    try {
      content = fs.readFileSync(source);
    } catch (error) {
      result.skipped.push({ path: source, reason: "无法读取：" + (error instanceof Error ? error.message : String(error)) });
      continue;
    }
    if (!isLegacyDistillMarkdown(content)) {
      result.skipped.push({ path: source, reason: "缺少“对话沉淀”Markdown 头，按非沉淀文件保留原样" });
      continue;
    }
    if (gitTrackedPath(kbDir, source)) {
      result.skipped.push({ path: source, reason: "文件已被 Git 跟踪，为避免在共享仓制造删除改动而跳过" });
      continue;
    }

    const hash = createHash("sha256").update(content).digest("hex").slice(0, 12);
    const backup = path.join(backupDir, `${entry.name}.${hash}.bak`);
    const target = path.join(distillDir, entry.name);
    const existingTarget = fs.lstatSync(target, { throwIfNoEntry: false });
    if (existingTarget && !sameFileBytes(target, content)) {
      result.skipped.push({ path: source, reason: "本机沉淀目录已有同名但内容不同的文件，为避免覆盖未迁移" });
      continue;
    }
    if (!dryRun) {
      if (!sameFileBytes(backup, content)) {
        if (fs.existsSync(backup)) {
          result.skipped.push({ path: source, reason: "备份路径存在不同内容，为避免覆盖未迁移" });
          continue;
        }
        writePrivateFileAtomic(backup, content);
      }
      if (!sameFileBytes(backup, content)) {
        result.skipped.push({ path: source, reason: "备份校验失败，源文件已保留" });
        continue;
      }
      if (!existingTarget) writePrivateFileAtomic(target, content);
      if (!sameFileBytes(target, content)) {
        result.skipped.push({ path: source, reason: "迁入目标校验失败，源文件已保留" });
        continue;
      }
      fs.unlinkSync(source);
    }
    result.migrated.push({ source, target, backup });
  }
  return result;
}
