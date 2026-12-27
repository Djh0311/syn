import { PURE_LABOR_ERROR_CODES } from "../../shared/contracts/apiKeyProviders";
import { isPureLaborExcludedSegment } from "../../shared/sensitivePaths";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { checkSecrets, redactExactAndInternalTokens } from "../../shared/redaction";
import { evaluateProjectSensitivity } from "../../shared/projectSensitivity";
import { httpError } from "../db";

const WORKSPACE_LIMIT = 256 * 1024 * 1024;
const PATCH_LIMIT = 8 * 1024 * 1024;
const UNPORTABLE = /[\\:\x00-\x1f\x7f]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)|~[1-9]/i;

function git(cwd: string, args: string[], limit: number, input?: Buffer, allowed = [0]): Promise<Buffer> {
  const unreachable = () => httpError(409, "苦力工作副本的 Git 操作失败，请检查仓库、改动冲突和文件大小");
  const device = process.platform === "win32" ? "NUL" : "/dev/null";
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "core.autocrlf=false", "-c", "core.attributesFile=" + device, ...args], {
      cwd, timeout: 25_000, windowsHide: true,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LANG: "C",
        GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: device, GIT_OPTIONAL_LOCKS: "0",
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
      else child.kill();
    });
    child.stdin.on("error", () => {});
    child.once("error", () => reject(unreachable()));
    child.once("close", (status) => {
      if (status === null || !allowed.includes(status) || size > limit) reject(unreachable());
      else resolve(Buffer.concat(chunks, size));
    });
    child.stdin.end(input);
  });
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
  const tree = (await git(repo, ["ls-tree", "-rz", "--full-tree", head], PATCH_LIMIT)).toString("utf8");
  const used = new Map<string, string>();
  const files: { rel: string; oid: string; mode: number }[] = [];
  for (const row of tree.split("\0").filter(Boolean)) {
    const match = /^(100644|100755|120000|160000) (?:blob|commit) ([a-f0-9]{40,64})\t([^\0]+)$/.exec(row);
    if (!match) throw httpError(409, "苦力工作副本无法识别 Git 树条目");
    const [, mode, oid, rel] = match;
    if (excluded(rel)) continue;
    const parts = pathParts(rel);
    if (mode === "120000" || mode === "160000" || parts.some(isPureLaborExcludedSegment) || evaluateProjectSensitivity({ projectCwd: rel }).sensitive) continue;
    for (let length = 1; length <= parts.length; length++) {
      const prefix = parts.slice(0, length).join("/");
      const key = prefix.normalize("NFC").toLowerCase();
      if (used.has(key) && used.get(key) !== prefix) throw httpError(409, "苦力工作副本遇到重名的文件路径");
      used.set(key, prefix);
    }
    files.push({ rel, oid, mode: mode === "100755" ? 0o755 : 0o644 });
  }
  if (!files.length) return;
  const contents = await git(repo, ["cat-file", "--batch"], WORKSPACE_LIMIT, Buffer.from(files.map(file => file.oid).join("\n") + "\n"));
  let start = 0;
  for (const file of files) {
    const headerEnd = contents.indexOf(10, start);
    const header = headerEnd >= 0 ? contents.toString("ascii", start, headerEnd) : "";
    const [oid, type, bytes] = header.split(" ");
    const size = Number(bytes);
    const end = headerEnd + 1 + size;
    if (oid !== file.oid || type !== "blob" || !Number.isSafeInteger(size) || size < 0 || contents[end] !== 10) {
      throw httpError(409, "苦力工作副本无法读取 Git 内容");
    }
    const value = contents.subarray(headerEnd + 1, end);
    start = end + 1;
    const text = value.toString("utf8");
    if (!checkSecrets(text).ok || redactExactAndInternalTokens(text) !== text) continue;
    const target = path.join(source, file.rel);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, value, { flag: "wx", mode: file.mode });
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
  const excludedPrefixes = knowledgeBasePrefixes(projectDir, repo, kbDir);
  const compare = pathComparison(repo);
  let gitRoot: string;
  try {
    gitRoot = (await git(repo, ["rev-parse", "--show-toplevel"], 65_536)).toString("utf8").trim();
  } catch {
    throw httpError(
      409,
      "当前项目不是 Git 仓库（或无提交记录），无法使用纯苦力隔离沙箱，请直接改用普通订阅入口或先初始化 Git 仓库",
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
  } catch {
    throw httpError(
      409,
      "当前 Git 仓库还没有提交记录（无有效 HEAD 提交），无法使用纯苦力隔离沙箱，请先创建首次提交或改用普通订阅入口",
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
