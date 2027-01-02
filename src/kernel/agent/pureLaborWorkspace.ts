import { PURE_LABOR_ERROR_CODES } from "../../shared/contracts/apiKeyProviders";
import { isPureLaborExcludedSegment } from "../../shared/sensitivePaths";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { checkSecrets, createBusinessStreamSanitizer, redactDiagnosticText } from "../../shared/redaction";
import { evaluateProjectSensitivity } from "../../shared/projectSensitivity";
import { httpError } from "../db";

const WORKSPACE_LIMIT = 256 * 1024 * 1024;
const PATCH_LIMIT = 8 * 1024 * 1024;
const UNPORTABLE = /[\\:\x00-\x1f\x7f]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)|~[1-9]/i;

/** Non-source verification/evidence prefixes excluded consistently across export, work copy, diff, and conflict check. */
export const DEFAULT_PURE_LABOR_EXCLUDED_PREFIXES = [
  "docs/harness/evidence",
] as const;

async function git(
  cwd: string, args: string[], limit: number, input?: Buffer, allowed = [0],
  consume?: (chunk: Buffer) => Promise<void>,
): Promise<Buffer> {
  const stage = args[0] === "apply" && args.includes("--check") ? "apply-check" : args[0];
  const device = process.platform === "win32" ? "NUL" : "/dev/null";
  const child = spawn("git", ["-c", "core.autocrlf=false", "-c", "core.attributesFile=" + device, ...args], {
    cwd, windowsHide: true,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LANG: "C",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: device, GIT_OPTIONAL_LOCKS: "0" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const chunks: Buffer[] = [];
  const errors: Buffer[] = [];
  let size = 0, stderrBytes = 0, captured = 0;
  let timedOut = false;
  let spawnError: Error | undefined;
  const closed = new Promise<{ status: number | null; signal: string | null }>(resolve => {
    child.once("error", error => { spawnError = error; resolve({ status: null, signal: null }); });
    child.once("close", (status, signal) => resolve({ status, signal }));
  });
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, 25_000);
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBytes += chunk.length;
    const kept = chunk.subarray(0, Math.max(0, 2048 - captured));
    captured += kept.length;
    if (kept.length) errors.push(kept);
  });
  child.stdin.on("error", () => {});
  child.stdin.end(input);
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > limit) { child.kill(); break; }
      if (consume) await consume(chunk);
      else chunks.push(chunk);
    }
    const { status, signal } = await closed;
    if (status === null || !allowed.includes(status) || size > limit || timedOut || spawnError) {
      const summary = redactDiagnosticText(Buffer.concat(errors).toString("utf8") || spawnError?.message || "").slice(0, 2048);
      throw httpError(409,
        `苦力工作副本 Git 阶段 ${stage} 失败，exit=${status ?? "null"} signal=${signal ?? "none"} timeout=${timedOut} bytes=${size} limit=${limit} stderrBytes=${stderrBytes} ${summary}`,
      );
    }
    return consume ? Buffer.alloc(0) : Buffer.concat(chunks, size);
  } catch (error) {
    child.kill();
    await closed;
    throw error;
  } finally { clearTimeout(timer); }
}

function pathParts(rel: string): string[] {
  const parts = rel.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || UNPORTABLE.test(part) || part.includes("\ufffd"))) {
    throw httpError(409, "苦力工作副本遇到不安全的文件路径");
  }
  return parts;
}

function physicalPath(candidate: string): string {
  const suffix: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(candidate), ...suffix);
    } catch (error) {
      const parent = path.dirname(candidate);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === candidate)
        throw httpError(403, "无法确认知识库目录边界");
      suffix.unshift(path.basename(candidate));
      candidate = parent;
    }
  }
}

function pathComparison(repo: string) {
  const foldCase = process.platform !== "linux" || repo.startsWith("/mnt/");
  return (value: string) => foldCase ? value.normalize("NFC").toLowerCase() : value;
}

function knowledgeBasePrefixes(projectDir: string, repo: string, kbDir?: string | null): string[] {
  if (!kbDir?.trim()) return [];
  const declared = path.resolve(kbDir.trim());
  const roots = new Set([path.resolve(projectDir), repo]);
  const boundaries = new Set([declared, physicalPath(declared)]);
  const compare = pathComparison(repo);
  const prefixes = new Set<string>();
  const inside = (relative: string) => !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
  for (const root of roots) {
    for (const boundary of boundaries) {
      if (inside(path.relative(compare(boundary), compare(root)))) {
        throw httpError(403, "项目工作目录位于知识库范围，不能使用苦力 Codex");
      }
      const relative = path.relative(compare(root), compare(boundary));
      if (inside(relative)) prefixes.add(relative.split(path.sep).join("/"));
    }
  }
  return [...prefixes];
}

function isExcludedPrefix(relative: string, prefixes: readonly string[]): boolean {
  return prefixes.some(prefix => relative === prefix || relative.startsWith(prefix + "/"));
}

async function writeCommittedFiles(repo: string, source: string, head: string, excluded: (relative: string) => boolean) {
  const tree = (await git(repo, ["ls-tree", "-rz", "-l", "--full-tree", head], PATCH_LIMIT)).toString("utf8");
  const used = new Map<string, string>();
  const files: { rel: string; oid: string; mode: number; size: number }[] = [];
  for (const row of tree.split("\0").filter(Boolean)) {
    const match = /^(100644|100755|120000|160000) (?:blob|commit) ([a-f0-9]{40,64}) +([0-9]+|-)\t([^\0]+)$/.exec(row);
    if (!match) throw httpError(409, "苦力工作副本无法识别 Git 树条目");
    const [, mode, oid, bytes, rel] = match;
    if (excluded(rel)) continue;
    const parts = pathParts(rel);
    if (mode === "120000" || mode === "160000" || parts.some(isPureLaborExcludedSegment) || evaluateProjectSensitivity({ projectCwd: rel }).sensitive) continue;
    for (let length = 1; length <= parts.length; length++) {
      const prefix = parts.slice(0, length).join("/");
      const key = prefix.normalize("NFC").toLowerCase();
      if (used.has(key) && used.get(key) !== prefix) throw httpError(409, "苦力工作副本遇到重名的文件路径");
      used.set(key, prefix);
    }
    const size = Number(bytes);
    if (!Number.isSafeInteger(size) || size < 0) throw httpError(409, "苦力工作副本 ls-tree 文件大小无效");
    files.push({ rel, oid, size, mode: mode === "100755" ? 0o755 : 0o644 });
  }
  if (!files.length) return;
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > WORKSPACE_LIMIT) {
    const dirs = new Map<string, number>();
    for (const file of files) {
      const parts = file.rel.split("/");
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join("/");
        dirs.set(dir, (dirs.get(dir) ?? 0) + file.size);
      }
    }
    const largestDirs = [...dirs].sort((a, b) => b[1] - a[1]).slice(0, 3);
    const largestFiles = [...files].sort((a, b) => b.size - a.size).slice(0, 3).map(file => [file.rel, file.size]);
    const detail = redactDiagnosticText(JSON.stringify({ largestDirs, largestFiles })).slice(0, 2048);
    throw httpError(409, `苦力工作副本 writeCommittedFiles/ls-tree 总大小超出审核上限，accumulatedBytes=${total} limitBytes=${WORKSPACE_LIMIT} ${detail}`);
  }
  const BATCH_LIMIT = 16 * 1024 * 1024;
  for (let begin = 0; begin < files.length;) {
    let end = begin, batchSize = 0;
    do { batchSize += files[end++].size; }
    while (end < files.length && batchSize + files[end].size <= BATCH_LIMIT);
    const batch = files.slice(begin, end);
    let index = 0, remaining = -1, header = "", awaitNewline = false, unsafe = false;
    let handle: fs.promises.FileHandle | undefined;
    let decoder = new TextDecoder();
    let sanitizer = createBusinessStreamSanitizer();
    let originalHash = createHash("sha256"), safeHash = createHash("sha256");
    let tail = "";
    const inspect = (text: string) => {
      originalHash.update(text);
      safeHash.update(sanitizer.push(text));
      if (!checkSecrets(tail + text).ok) unsafe = true;
      tail = (tail + text).slice(-1024);
    };
    try {
      await git(repo, ["cat-file", "--batch"], batchSize + batch.length * 200,
        Buffer.from(batch.map(file => file.oid).join("\n") + "\n"), [0], async chunk => {
          let offset = 0;
          while (offset < chunk.length) {
            const file = batch[index];
            if (!file) throw httpError(409, "苦力工作副本 cat-file 返回了多余内容");
            if (awaitNewline) {
              if (chunk[offset++] !== 10) throw httpError(409, "苦力工作副本 cat-file 内容边界无效");
              await handle!.close(); handle = undefined;
              inspect(decoder.decode());
              safeHash.update(sanitizer.flush());
              unsafe ||= originalHash.digest("hex") !== safeHash.digest("hex");
              if (unsafe) {
                const targetPath = path.join(source, file.rel);
                await fs.promises.unlink(targetPath);
                let dir = path.dirname(targetPath);
                while (dir !== source && dir.startsWith(source + path.sep)) {
                  try { await fs.promises.rmdir(dir); } catch (rmdirErr) { void rmdirErr; break; }
                  dir = path.dirname(dir);
                }
              }
              index++; remaining = -1; awaitNewline = false; header = ""; tail = ""; unsafe = false;
              decoder = new TextDecoder(); sanitizer = createBusinessStreamSanitizer();
              originalHash = createHash("sha256"); safeHash = createHash("sha256");
              continue;
            }
            if (remaining < 0) {
              const newline = chunk.indexOf(10, offset);
              const stop = newline < 0 ? chunk.length : newline;
              header += chunk.toString("ascii", offset, stop);
              if (header.length > 180) throw httpError(409, "苦力工作副本 cat-file 头部超限");
              offset = stop;
              if (newline < 0) continue;
              offset++;
              if (header !== file.oid + " blob " + file.size) throw httpError(409, "苦力工作副本 cat-file 文件大小或对象不一致");
              remaining = file.size;
              const target = path.join(source, file.rel);
              await fs.promises.mkdir(path.dirname(target), { recursive: true });
              handle = await fs.promises.open(target, "wx", file.mode);
              if (!remaining) awaitNewline = true;
              continue;
            }
            const stop = Math.min(chunk.length, offset + remaining);
            const bytes = chunk.subarray(offset, stop);
            await handle!.writeFile(bytes);
            inspect(decoder.decode(bytes, { stream: true }));
            remaining -= bytes.length; offset = stop;
            if (!remaining) awaitNewline = true;
          }
        });
      if (index !== batch.length || handle) throw httpError(409, "苦力工作副本 cat-file 内容不完整");
    } finally { await handle?.close(); }
    begin = end;
  }
}

async function checkReviewFiles(work: string, excluded: (relative: string) => boolean) {
  let total = 0;
  let count = 0;
  const queue = [""];
  for (let i = 0; i < queue.length; i++) {
    for (const name of await fs.promises.readdir(path.join(work, queue[i]))) {
      const rel = queue[i] ? queue[i] + "/" + name : name;
      if (excluded(rel) || pathParts(rel).some(isPureLaborExcludedSegment)) throw httpError(409, "苦力工作副本包含受限路径");
      const stat = await fs.promises.lstat(path.join(work, rel));
      if (++count > 100_000) throw httpError(409, "苦力工作副本文件数量超出审核上限");
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        queue.push(rel);
      } else if (stat.isFile() && stat.nlink === 1) {
        total += stat.size;
        if (total > WORKSPACE_LIMIT) throw httpError(409, "苦力工作副本总大小超出审核上限");
      } else {
        throw httpError(409, "苦力工作副本包含链接或特殊文件");
      }
    }
  }
}

export type PureLaborReview = { id: string; patch: string };

export type PureLaborWorkspaceReference = {
  folder: string; projectDir: string; repo: string; head: string; repoIdentity: string; excludedPrefixes?: string[];
};

function repositoryIdentity(repo: string) {
  const { dev, ino } = fs.statSync(repo, { bigint: true });
  return String(dev) + ":" + String(ino);
}

export async function createPureLaborWorkspace(projectDir: string, runtimeDir: string, kbDir?: string | null) {
  let repo: string;
  try {
    repo = fs.realpathSync(projectDir);
  } catch {
    throw httpError(
      409,
      "当前项目目录不存在或无法访问，无法使用纯苦力隔离沙箱，请检查项目路径或改用普通订阅入口",
      { code: PURE_LABOR_ERROR_CODES.PROJECT_INELIGIBLE, category: "project_ineligible", retryable: false },
    );
  }
  const repoIdentity = repositoryIdentity(repo);
  const compare = pathComparison(repo);
  const excludedPrefixes = [...new Set([
    ...DEFAULT_PURE_LABOR_EXCLUDED_PREFIXES.map(compare),
    ...knowledgeBasePrefixes(projectDir, repo, kbDir),
  ])];
  let gitRoot: string;
  try {
    gitRoot = (await git(repo, ["rev-parse", "--show-toplevel"], 65_536)).toString("utf8").trim();
  } catch (err) {
    const diag = redactDiagnosticText(err instanceof Error ? err.message : String(err ?? "")).slice(0, 1024);
    throw httpError(
      409,
      `当前项目不是 Git 仓库（或无提交记录），无法使用纯苦力隔离沙箱，请直接改用普通订阅入口或先初始化 Git 仓库${diag ? `（Git 诊断：${diag}）` : ""}`,
      { code: PURE_LABOR_ERROR_CODES.PROJECT_INELIGIBLE, category: "project_ineligible", retryable: false },
    );
  }
  if (!gitRoot || fs.realpathSync(gitRoot) !== repo) {
    throw httpError(
      409,
      "苦力 Codex 需要使用当前 Git 项目的根目录，请切换到 Git 根目录或直接改用普通订阅入口",
      { code: PURE_LABOR_ERROR_CODES.PROJECT_INELIGIBLE, category: "project_ineligible", retryable: false },
    );
  }
  let head: string;
  try {
    head = (await git(repo, ["rev-parse", "--verify", "HEAD^{commit}"], 65_536)).toString("utf8").trim();
  } catch (err) {
    const diag = redactDiagnosticText(err instanceof Error ? err.message : String(err ?? "")).slice(0, 1024);
    throw httpError(
      409,
      `当前 Git 仓库还没有提交记录（无有效 HEAD 提交），无法使用纯苦力隔离沙箱，请先创建首次提交或改用普通订阅入口${diag ? `（Git 诊断：${diag}）` : ""}`,
      { code: PURE_LABOR_ERROR_CODES.PROJECT_INELIGIBLE, category: "project_ineligible", retryable: false },
    );
  }
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.join(runtimeDir, "labor-"));
  try {
    const baseline = path.join(root, "base");
    fs.mkdirSync(baseline);
    await writeCommittedFiles(repo, baseline, head, relative => isExcludedPrefix(compare(relative), excludedPrefixes));
    await fs.promises.cp(baseline, path.join(root, "work"), { recursive: true, errorOnExist: true, force: false });
    return openPureLaborWorkspace(runtimeDir, { folder: path.basename(root), projectDir: path.resolve(projectDir), repo, head, repoIdentity, excludedPrefixes });
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

export function openPureLaborWorkspace(runtimeDir: string, reference: PureLaborWorkspaceReference) {
  const { folder, projectDir, repo, head, repoIdentity, excludedPrefixes = [] } = reference;
  if (!/^labor-[a-z0-9]{6}$/i.test(folder) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ||
      !path.isAbsolute(projectDir) || !path.isAbsolute(repo) || !/^\d+:\d+$/.test(repoIdentity)) {
    throw httpError(409, "苦力工作副本登记无效，保留现场");
  }
  const root = path.join(runtimeDir, folder);
  const dir = path.join(root, "work");
  function assertDirectories() {
    if (![root, path.join(root, "base"), dir].every(candidate => fs.lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory())) {
      throw httpError(409, "苦力工作副本目录已变化，保留现场");
    }
  }
  assertDirectories();
  const close = () => fs.rmSync(root, { recursive: true, force: true });
  const compare = pathComparison(repo);
  const reviewNonce = randomUUID();

  const compute = async () => {
    assertDirectories();
    await checkReviewFiles(dir, relative => isExcludedPrefix(compare(relative), excludedPrefixes));
    const bytes = await git(root, ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--binary", "--", "base", "work"], PATCH_LIMIT, undefined, [0, 1]);
    return {
      id: createHash("sha256").update(reviewNonce).update(root).update(head).update(bytes).digest("hex"),
      bytes,
    };
  };
  let reviewed: string | undefined;
  return {
    dir,
    reference,
    coversKnowledgeBase(kbDir?: string | null) {
      return knowledgeBasePrefixes(projectDir, repo, kbDir).every(prefix => isExcludedPrefix(prefix, excludedPrefixes));
    },
    async isEmpty() { return (await compute()).bytes.length === 0; },
    async review() {
      const { id, bytes } = await compute();
      reviewed = id;
      return { id, patch: bytes.toString("utf8") };
    },
    async apply(reviewId: string, expectedProjectDir = projectDir) {
      if (!reviewed || reviewed !== reviewId) throw httpError(409, "请先审阅这版工作副本");
      const { id, bytes } = await compute();
      if (id !== reviewId) throw httpError(409, "工作副本已经变化，请重新审阅");
      let sameRepository = false;
      try {
        sameRepository = fs.realpathSync(expectedProjectDir) === repo && fs.realpathSync(projectDir) === repo &&
          repositoryIdentity(repo) === repoIdentity;
      } catch {
        throw httpError(409, "原项目目录已经变化，已停止合并");
      }
      if (!sameRepository || (await git(repo, ["rev-parse", "--verify", "HEAD^{commit}"], 65_536)).toString("utf8").trim() !== head) {
        throw httpError(409, "项目基线已经变化，已停止合并");
      }
      if (bytes.length) {
        await git(repo, ["apply", "--check", "--binary", "-p2", "-"], PATCH_LIMIT, bytes);
        await git(repo, ["apply", "--binary", "-p2", "-"], PATCH_LIMIT, bytes);
      }
      reviewed = undefined;
    },
    close,
  };
}
