#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  DESKTOP_ASAR_UNPACK_ARTIFACTS,
  DESKTOP_BUILD_ASSETS,
  WIN_DELTA_CORE_ARTIFACTS,
} from "../build/release-artifacts.mjs";

const DEFAULT_ASAR_UNPACK = DESKTOP_ASAR_UNPACK_ARTIFACTS;
const OPTIONAL_BUILD_ASSETS = DESKTOP_BUILD_ASSETS;

function sha256Bytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function readExpectedAsarMinSize(asarPath) {
  const fd = fs.openSync(asarPath, "r");
  try {
    const fileSize = fs.fstatSync(fd).size;
    if (fileSize < 16) return { fileSize, minSize: null };
    const prefix = Buffer.alloc(16);
    if (fs.readSync(fd, prefix, 0, 16, 0) < 16) return { fileSize, minSize: null };
    const sizePickle = prefix.readUInt32LE(0);
    const headerSize = prefix.readUInt32LE(4);
    const headerPickle = prefix.readUInt32LE(8);
    const strLen = prefix.readUInt32LE(12);
    if (sizePickle !== 4 || headerSize < 8 || 8 + headerSize > fileSize || 4 + strLen > headerPickle || 16 + strLen > 8 + headerSize) {
      return { fileSize, minSize: null };
    }
    const headerJsonBuf = Buffer.alloc(strLen);
    if (fs.readSync(fd, headerJsonBuf, 0, strLen, 16) < strLen) return { fileSize, minSize: null };
    const headerTotal = 8 + headerSize;
    const parsed = JSON.parse(headerJsonBuf.toString("utf8"));
    if (!parsed || typeof parsed.files !== "object") return { fileSize, minSize: null };
    let maxEnd = headerTotal;
    const walk = (files) => {
      for (const node of Object.values(files)) {
        if (!node || typeof node !== "object") continue;
        if (node.files) walk(node.files);
        else if (node.unpacked !== true && typeof node.size === "number" && node.size > 0) {
          const end = headerTotal + Number(node.offset ?? 0) + node.size;
          if (end > maxEnd) maxEnd = end;
        }
      }
    };
    walk(parsed.files);
    return { fileSize, minSize: maxEnd };
  } finally {
    fs.closeSync(fd);
  }
}

async function waitForFlushedAsar(asarPath, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let lastSize = -1;
  while (Date.now() < deadline) {
    try {
      const { fileSize, minSize } = readExpectedAsarMinSize(asarPath);
      if (minSize !== null && fileSize >= minSize && fileSize === lastSize) return;
      lastSize = fileSize;
    } catch {
      lastSize = -1;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  const { fileSize, minSize } = readExpectedAsarMinSize(asarPath);
  if (minSize === null || fileSize < minSize) {
    throw new Error(`app.asar 写入未完整刷盘（实际 ${fileSize} B，预期 >= ${String(minSize)} B）`);
  }
}

function assertSafeRelativePath(relPath) {
  if (typeof relPath !== "string" || !relPath || /[\0\r\n]/.test(relPath)) {
    throw new Error(`非法相对路径: ${String(relPath)}`);
  }
  const normalized = relPath.split(path.sep).join("/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`禁止绝对路径或盘符路径: ${relPath}`);
  }
  const parts = normalized.split("/");
  if (parts.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new Error(`禁止路径穿越: ${relPath}`);
  }
  return normalized;
}

export function parseElectronMajor(version) {
  if (typeof version === "number") {
    return Number.isSafeInteger(version) && version > 0 ? version : null;
  }
  if (typeof version !== "string") return null;
  const cleaned = version.trim().replace(/^[v^~>=<\s]+/, "");
  if (!cleaned) return null;
  const match = /^(\d+)(?:\.\d+)*(?:[-+].*)?$/.exec(cleaned);
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isSafeInteger(major) && major > 0 ? major : null;
}

export function shouldUseWinDelta(currentElectronVersion, targetElectronVersion) {
  const currentMajor = parseElectronMajor(currentElectronVersion);
  const targetMajor = parseElectronMajor(targetElectronVersion);
  return currentMajor !== null && targetMajor !== null && currentMajor === targetMajor;
}

export function resolveExpectedElectronVersion(repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")) {
  const root = path.resolve(repoRoot);
  const installedElectronPkg = path.join(root, "node_modules", "electron", "package.json");
  if (fs.existsSync(installedElectronPkg)) {
    const parsed = JSON.parse(fs.readFileSync(installedElectronPkg, "utf8"));
    if (typeof parsed.version === "string" && parseElectronMajor(parsed.version) !== null) {
      return parsed.version.trim();
    }
  }
  const rootPkgPath = path.join(root, "package.json");
  if (fs.existsSync(rootPkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(rootPkgPath, "utf8"));
    const raw = pkg?.devDependencies?.electron ?? pkg?.dependencies?.electron;
    if (typeof raw === "string" && parseElectronMajor(raw) !== null) {
      return raw.trim().replace(/^[v^~>=<\s]+/, "");
    }
  }
  throw new Error(`无法从 ${root} 解析 Electron 版本`);
}

function tryLoadAsarFromRequire(baseRequire) {
  const tryLoad = (reqFn, id) => {
    try {
      const mod = reqFn(id);
      const resolved = mod?.default && typeof mod.default.createPackageWithOptions === "function" ? mod.default : mod;
      if (resolved && typeof resolved.createPackageWithOptions === "function") {
        return resolved;
      }
    } catch {
      return null;
    }
    return null;
  };

  const direct = tryLoad(baseRequire, "@electron/asar");
  if (direct) return direct;

  for (const hostPkg of ["electron-builder", "app-builder-lib"]) {
    try {
      const hostEntry = baseRequire.resolve(hostPkg);
      const hostReq = createRequire(hostEntry);
      const nested = tryLoad(hostReq, "@electron/asar");
      if (nested) return nested;
      if (hostPkg === "electron-builder") {
        const ablEntry = hostReq.resolve("app-builder-lib");
        const ablReq = createRequire(ablEntry);
        const fromAbl = tryLoad(ablReq, "@electron/asar");
        if (fromAbl) return fromAbl;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export function loadAsarModule(repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")) {
  const root = path.resolve(repoRoot);
  const pkgAnchor = path.join(root, "package.json");
  const requireCandidates = [];
  if (fs.existsSync(pkgAnchor)) {
    requireCandidates.push(createRequire(pkgAnchor));
  }
  requireCandidates.push(createRequire(import.meta.url));

  for (const reqFn of requireCandidates) {
    const loaded = tryLoadAsarFromRequire(reqFn);
    if (loaded) return loaded;
  }

  const pnpmRoots = [
    path.join(root, "node_modules", ".pnpm"),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "node_modules", ".pnpm"),
  ];
  for (const pnpmDir of pnpmRoots) {
    if (!fs.existsSync(pnpmDir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(pnpmDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const asarDirs = entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("@electron+asar"))
      .map((entry) => entry.name)
      .sort()
      .reverse();
    for (const dirName of asarDirs) {
      const asarPkgDir = path.join(pnpmDir, dirName, "node_modules", "@electron", "asar");
      const asarPkgJson = path.join(asarPkgDir, "package.json");
      if (!fs.existsSync(asarPkgJson)) continue;
      try {
        const req = createRequire(asarPkgJson);
        const mod = req(asarPkgDir);
        const resolved = mod?.default && typeof mod.default.createPackageWithOptions === "function" ? mod.default : mod;
        if (resolved && typeof resolved.createPackageWithOptions === "function") {
          return resolved;
        }
      } catch {
        // Try next pnpm candidate
      }
    }
  }

  throw new Error(`未找到可用的 @electron/asar 模块（已检查 electron-builder / app-builder-lib 与 ${path.join(root, "node_modules", ".pnpm")}）`);
}

function readRegularFileChecked(filePath) {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) throw new Error(`缺少必需构建文件: ${filePath}`);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`拒绝符号链接或非常规文件: ${filePath}`);
  }
  return fs.readFileSync(filePath);
}

function copyRegularTree(srcDir, destDir) {
  const st = fs.lstatSync(srcDir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`源目录无效或为符号链接: ${srcDir}`);
  }
  fs.mkdirSync(destDir, { recursive: true, mode: 0o755 });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const from = path.join(srcDir, entry.name);
    const to = path.join(destDir, entry.name);
    const entryStat = fs.lstatSync(from);
    if (entryStat.isSymbolicLink()) {
      throw new Error(`构建产物目录禁止包含符号链接: ${from}`);
    }
    if (entryStat.isDirectory()) {
      copyRegularTree(from, to);
    } else if (entryStat.isFile()) {
      fs.writeFileSync(to, fs.readFileSync(from), { mode: entryStat.mode & 0o777 || 0o644 });
    }
  }
}

async function resolveAsarUnpackPatterns(repoRoot) {
  const unpackSet = new Set(DEFAULT_ASAR_UNPACK);
  const builderConfigPath = path.join(repoRoot, "build", "electron-builder.config.mjs");
  if (fs.existsSync(builderConfigPath)) {
    try {
      const mod = await import(pathToFileURL(builderConfigPath).href);
      const list = mod?.default?.asarUnpack;
      if (Array.isArray(list)) {
        for (const item of list) {
          if (typeof item === "string" && item.trim()) {
            unpackSet.add(assertSafeRelativePath(item.trim().replaceAll("\\", "/")));
          }
        }
      }
    } catch {
      // Keep default unpack list if config cannot be imported in a synthetic fixture
    }
  }
  return [...unpackSet].filter((rel) => fs.existsSync(path.join(repoRoot, ...rel.split("/"))));
}

function collectResourcesManifestFiles(outRoot) {
  const resourcesRoot = path.join(outRoot, "resources");
  const out = [];
  const walk = (dir) => {
    const dst = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!dst || dst.isSymbolicLink() || !dst.isDirectory()) {
      throw new Error(`增量包资源目录非法: ${dir}`);
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new Error(`增量包禁止包含符号链接: ${full}`);
      }
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const relPath = assertSafeRelativePath(path.relative(outRoot, full));
        if (!relPath.startsWith("resources/")) {
          throw new Error(`增量包文件路径越界: ${relPath}`);
        }
        const bytes = fs.readFileSync(full);
        out.push({
          relPath,
          sha256: sha256Bytes(bytes),
          size: bytes.length,
        });
      }
    }
  };
  walk(resourcesRoot);
  return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

export async function packWinDelta({
  repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  outDir,
  version,
  expectedElectronVersion,
} = {}) {
  const root = path.resolve(repoRoot);
  if (!outDir || typeof outDir !== "string" || !outDir.trim()) {
    throw new Error("packWinDelta 需要显式指定 --out / outDir");
  }
  const targetOut = path.resolve(outDir);
  if (
    targetOut === root ||
    targetOut === path.join(root, "src") ||
    targetOut === path.join(root, ".git") ||
    root.startsWith(targetOut + path.sep)
  ) {
    throw new Error(`拒绝将增量包输出到源码或父目录: ${targetOut}`);
  }

  const rootPkgRaw = readRegularFileChecked(path.join(root, "package.json")).toString("utf8");
  const rootPkg = JSON.parse(rootPkgRaw);
  const targetVersion = String(version ?? rootPkg.version ?? "").trim();
  if (!targetVersion || /[\\/\0]|\.\./.test(targetVersion)) {
    throw new Error(`非法版本号: ${targetVersion}`);
  }

  const resolvedElectronVersion = String(expectedElectronVersion ?? resolveExpectedElectronVersion(root)).trim();
  const expectedElectronMajor = parseElectronMajor(resolvedElectronVersion);
  if (expectedElectronMajor === null) {
    throw new Error(`非法 Electron 版本号: ${resolvedElectronVersion}`);
  }

  // Ensure core build outputs exist before packing
  let bootBundleBytes = null;
  for (const rel of WIN_DELTA_CORE_ARTIFACTS) {
    const bytes = readRegularFileChecked(path.join(root, ...rel.split("/")));
    if (rel === "dist/main/boot.cjs") bootBundleBytes = bytes;
  }
  if (!bootBundleBytes) {
    throw new Error("缺少必需构建文件: dist/main/boot.cjs");
  }

  const asar = loadAsarModule(root);
  const unpackRelPaths = await resolveAsarUnpackPatterns(root);
  const unpackBasenames = [...new Set(unpackRelPaths.map((rel) => path.posix.basename(rel)))];

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-win-delta-stage-"));
  try {
    const stagedPkg = { ...rootPkg, version: targetVersion };
    fs.writeFileSync(path.join(stageDir, "package.json"), JSON.stringify(stagedPkg, null, 2) + "\n", "utf8");
    copyRegularTree(path.join(root, "dist", "main"), path.join(stageDir, "dist", "main"));
    copyRegularTree(path.join(root, "dist", "renderer"), path.join(stageDir, "dist", "renderer"));
    for (const assetRel of OPTIONAL_BUILD_ASSETS) {
      const srcAsset = path.join(root, ...assetRel.split("/"));
      if (fs.existsSync(srcAsset)) {
        const destAsset = path.join(stageDir, ...assetRel.split("/"));
        fs.mkdirSync(path.dirname(destAsset), { recursive: true });
        fs.writeFileSync(destAsset, readRegularFileChecked(srcAsset));
      }
    }

    const resourcesDir = path.join(targetOut, "resources");
    const asarOutPath = path.join(resourcesDir, "app.asar");
    const unpackedOutPath = path.join(resourcesDir, "app.asar.unpacked");
    const bootAppDir = path.join(resourcesDir, "app");
    const manifestPath = path.join(targetOut, "delta-manifest.json");

    fs.mkdirSync(resourcesDir, { recursive: true, mode: 0o755 });
    fs.rmSync(asarOutPath, { force: true });
    fs.rmSync(unpackedOutPath, { recursive: true, force: true });
    fs.rmSync(bootAppDir, { recursive: true, force: true });
    fs.rmSync(manifestPath, { force: true });

    const unpackPattern =
      unpackBasenames.length === 1
        ? `**/dist/main/${unpackBasenames[0]}`
        : unpackBasenames.length > 1
          ? `**/dist/main/{${unpackBasenames.join(",")}}`
          : undefined;

    const maybeStream = await asar.createPackageWithOptions(stageDir, asarOutPath, {
      dot: false,
      ...(unpackPattern ? { unpack: unpackPattern } : {}),
    });
    // @electron/asar@3.4.1 writeFileListToStream returns `out.end()` (the WriteStream) without awaiting stream close/finish;
    // await stream completion directly when returned, then verify header-declared payload bounds are flushed to disk.
    if (maybeStream && typeof maybeStream === "object" && typeof maybeStream.on === "function") {
      await finished(maybeStream);
    }
    await waitForFlushedAsar(asarOutPath, 3000);

    // External Boot Shim matching build/after-pack.cjs & src/main/bootShim.ts
    fs.mkdirSync(bootAppDir, { recursive: true, mode: 0o755 });
    fs.writeFileSync(path.join(bootAppDir, "boot.cjs"), bootBundleBytes, { mode: 0o644 });
    fs.writeFileSync(
      path.join(bootAppDir, "package.json"),
      JSON.stringify(
        {
          name: "syn-v2",
          version: targetVersion,
          private: true,
          main: "boot.cjs",
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    const files = collectResourcesManifestFiles(targetOut);
    const createdAt = new Date().toISOString();
    const manifest = {
      schemaVersion: 1,
      mode: "win-delta",
      version: targetVersion,
      expectedElectronVersion: resolvedElectronVersion,
      expectedElectronMajor,
      createdAt,
      files,
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

    const totalBytes = files.reduce((sum, item) => sum + item.size, 0);
    return {
      ok: true,
      mode: "win-delta",
      outDir: targetOut,
      manifestPath,
      version: targetVersion,
      expectedElectronVersion: resolvedElectronVersion,
      expectedElectronMajor,
      createdAt,
      fileCount: files.length,
      totalBytes,
      unpackedFiles: unpackRelPaths,
      files,
    };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

async function runCli() {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      version: { type: "string" },
      "electron-version": { type: "string" },
      "repo-root": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help || !values.out) {
    console.log(
      [
        "Usage: node scripts/pack-win-delta.mjs --out <dir> [--version <ver>] [--electron-version <ver>] [--repo-root <dir>]",
      ].join("\n"),
    );
    if (!values.help && !values.out) process.exitCode = 1;
    return;
  }

  const result = await packWinDelta({
    repoRoot: values["repo-root"] ? path.resolve(values["repo-root"]) : undefined,
    outDir: values.out,
    version: values.version,
    expectedElectronVersion: values["electron-version"],
  });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

const isCliEntry =
  Boolean(process.argv[1]) &&
  path.basename(process.argv[1]) === "pack-win-delta.mjs" &&
  (() => {
    try {
      return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
    } catch {
      return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
    }
  })();

if (isCliEntry) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
