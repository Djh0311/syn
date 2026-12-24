import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT_CONFIG_FILES = ["pnpm-lock.yaml", "package.json", "index.html", "vite.config.ts", "tsdown.config.ts"];
const IGNORED_DIRS = new Set(["node_modules", "dist", ".git", ".m1-tmp", "__pycache__"]);

export function walkFilesSorted(root, base = root, out = []) {
  if (!fs.existsSync(root)) return out;
  for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) walkFilesSorted(full, base, out);
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

export function atomicWriteJsonFile(targetPath, data) {
  const abs = path.resolve(targetPath);
  const dir = path.dirname(abs);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(abs)}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o644 });
    fs.renameSync(tmp, abs);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function computeSourceTreeSha256(repoRoot) {
  const root = path.resolve(repoRoot);
  const files = [
    ...walkFilesSorted(path.join(root, "src"), root),
    ...walkFilesSorted(path.join(root, "build"), root),
    ...walkFilesSorted(path.join(root, "scripts"), root),
    ...ROOT_CONFIG_FILES.filter((rel) => fs.existsSync(path.join(root, rel))),
  ].sort();
  const hash = createHash("sha256");
  for (const rel of files) {
    const bytes = fs.readFileSync(path.join(root, rel));
    hash.update(rel, "utf8");
    hash.update("\0");
    hash.update(bytes);
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function currentGitHead(repoRoot) {
  const run = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8", timeout: 3000 });
  return run.status === 0 ? run.stdout.trim() : null;
}

export function buildStampPath(repoRoot) {
  return path.join(path.resolve(repoRoot), "dist/main/.syn-build-stamp.json");
}

export function writeBuildStamp(repoRoot) {
  const root = path.resolve(repoRoot);
  const stamp = {
    schemaVersion: 1,
    gitHead: currentGitHead(root),
    sourceTreeSha256: computeSourceTreeSha256(root),
  };
  atomicWriteJsonFile(buildStampPath(root), stamp);
  return stamp;
}

export function readBuildStamp(repoRoot) {
  try {
    return JSON.parse(fs.readFileSync(buildStampPath(repoRoot), "utf8"));
  } catch {
    return null;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  writeBuildStamp(path.resolve(process.argv[2] ?? "."));
}
