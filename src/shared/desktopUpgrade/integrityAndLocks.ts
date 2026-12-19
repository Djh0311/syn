import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "../blackbox";
import {
  ASAR_CANDIDATES,
  assertNotSourceDirectory,
  type AsarIntegrityResult,
  computeDirectoryTreeDigest,
  type DesktopFileLockProbe,
  desktopInstanceLockPath,
  type DesktopLockBlocker,
  type DesktopLockReport,
  type DesktopPairManifest,
  DesktopPairManifestSchema,
  DesktopUpgradeError,
  DesktopVersionId,
  EXE_CANDIDATES,
  isPidAlive,
  lstatSafe,
  MAX_ASAR_DEPTH,
  MAX_ASAR_ENTRIES,
  MAX_UNPACKED_LOCK_SCAN,
  normalizeRelPath,
  nowIso,
  rawFs,
  readRegularFileBytes,
  realpathSafe,
  resolveInside,
  sha256Buffer,
  sha256File,
} from "./typesAndFs";

/**
 * Pure-Node Chromium Pickle + Electron ASAR binary integrity verifier (via raw/original-fs).
 * Detects truncated/corrupt headers, malformed JSON, path traversal entries,
 * out-of-bounds payload offsets, and per-file SHA-256 integrity mismatches.
 */
export function verifyAsarIntegrity(
  asarPath: string,
  opts: {
    expectedSize?: number;
    expectedSha256?: string;
    verifyPayloadIntegrity?: boolean;
    requiredEntries?: string[];
  } = {},
): AsarIntegrityResult {
  const resolved = path.resolve(asarPath);
  const st = lstatSafe(resolved);
  if (!st) {
    return { ok: false, path: resolved, code: "ENOENT", reason: `未找到 ASAR 文件：${resolved}` };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, path: resolved, code: "NOT_REGULAR_FILE", reason: `ASAR 必须为普通文件（禁止符号链接）：${resolved}` };
  }
  let buf: Buffer;
  try {
    buf = readRegularFileBytes(resolved);
  } catch (err) {
    return {
      ok: false,
      path: resolved,
      code: "READ_ERROR",
      reason: `读取 ASAR 失败：${redactSecrets(err instanceof Error ? err.message : String(err))}`,
    };
  }
  const fileSize = buf.length;
  if (opts.expectedSize !== undefined && fileSize !== opts.expectedSize) {
    return {
      ok: false,
      path: resolved,
      code: "SIZE_MISMATCH",
      reason: `ASAR 字节长度不匹配（期望 ${opts.expectedSize}，实际 ${fileSize}）`,
    };
  }
  const sha256 = sha256Buffer(buf);
  if (opts.expectedSha256 !== undefined && sha256 !== opts.expectedSha256.toLowerCase()) {
    return {
      ok: false,
      path: resolved,
      code: "SHA256_MISMATCH",
      reason: `ASAR SHA-256 校验失败`,
    };
  }
  if (fileSize < 16) {
    return { ok: false, path: resolved, code: "TRUNCATED_HEADER", reason: `ASAR 头部被截断（仅 ${fileSize} 字节）` };
  }

  const sizePickleSize = buf.readUInt32LE(0);
  const headerSize = buf.readUInt32LE(4);
  const headerPickleSize = buf.readUInt32LE(8);
  const stringSize = buf.readUInt32LE(12);
  const headerTotal = 8 + headerSize;

  if (
    sizePickleSize !== 4 ||
    headerSize < 8 ||
    headerTotal > fileSize ||
    headerPickleSize < 4 ||
    headerPickleSize > headerSize - 4 ||
    stringSize === 0 ||
    4 + stringSize > headerPickleSize ||
    16 + stringSize > headerTotal
  ) {
    return {
      ok: false,
      path: resolved,
      code: "INVALID_PICKLE",
      reason: `ASAR Pickle 头部结构损坏（headerSize=${headerSize}, stringSize=${stringSize}, fileSize=${fileSize}）`,
    };
  }

  let parsed: unknown;
  try {
    const headerText = buf.subarray(16, 16 + stringSize).toString("utf8");
    parsed = JSON.parse(headerText);
  } catch (err) {
    return {
      ok: false,
      path: resolved,
      code: "INVALID_JSON",
      reason: `ASAR 头 JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, path: resolved, code: "INVALID_JSON", reason: "ASAR 头根对象非法" };
  }
  const rootFiles = (parsed as { files?: unknown }).files;
  if (!rootFiles || typeof rootFiles !== "object" || Array.isArray(rootFiles)) {
    return { ok: false, path: resolved, code: "INVALID_JSON", reason: "ASAR 头缺少 files 目录索引" };
  }

  const verifyPayload = opts.verifyPayloadIntegrity !== false;
  let fileCount = 0;
  let entryCount = 0;
  let verifiedPayloadEntries = 0;
  const seenPaths = new Set<string>();

  const walk = (filesObj: Record<string, unknown>, prefix: string, depth: number): AsarIntegrityResult | null => {
    if (depth > MAX_ASAR_DEPTH) {
      return { ok: false, path: resolved, code: "INVALID_JSON", reason: "ASAR 目录层级超出上限" };
    }
    for (const [name, rawNode] of Object.entries(filesObj)) {
      entryCount += 1;
      if (entryCount > MAX_ASAR_ENTRIES) {
        return { ok: false, path: resolved, code: "INVALID_JSON", reason: "ASAR 条目数量超出安全上限" };
      }
      if (!name || name === "." || name === ".." || /[\\/\0]/.test(name)) {
        return { ok: false, path: resolved, code: "PATH_TRAVERSAL", reason: `ASAR 含非法路径段：${name}` };
      }
      if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) {
        return { ok: false, path: resolved, code: "INVALID_JSON", reason: `ASAR 节点结构非法：${name}` };
      }
      const node = rawNode as Record<string, unknown>;
      const rel = prefix ? `${prefix}/${name}` : name;
      if (node.files !== undefined) {
        if (!node.files || typeof node.files !== "object" || Array.isArray(node.files)) {
          return { ok: false, path: resolved, code: "INVALID_JSON", reason: `ASAR 子目录索引非法：${rel}` };
        }
        const subErr = walk(node.files as Record<string, unknown>, rel, depth + 1);
        if (subErr) return subErr;
        continue;
      }
      if (typeof node.link === "string") {
        const normalizedLink = node.link.replaceAll("\\", "/");
        if (normalizedLink.startsWith("/") || normalizedLink.split("/").includes("..")) {
          return { ok: false, path: resolved, code: "PATH_TRAVERSAL", reason: `ASAR 链接指向越界路径：${rel}` };
        }
        seenPaths.add(rel);
        continue;
      }
      if (typeof node.size !== "number" || !Number.isSafeInteger(node.size) || node.size < 0) {
        return { ok: false, path: resolved, code: "INVALID_JSON", reason: `ASAR 文件长度字段非法：${rel}` };
      }
      fileCount += 1;
      seenPaths.add(rel);
      if (node.unpacked === true) continue;

      let offset = 0;
      if (node.size > 0) {
        if (typeof node.offset !== "string" || !/^\d+$/.test(node.offset)) {
          return { ok: false, path: resolved, code: "OUT_OF_BOUNDS", reason: `ASAR 文件偏移非法：${rel}` };
        }
        offset = Number(node.offset);
        if (!Number.isSafeInteger(offset) || offset < 0) {
          return { ok: false, path: resolved, code: "OUT_OF_BOUNDS", reason: `ASAR 文件偏移溢出：${rel}` };
        }
      } else if (node.offset !== undefined) {
        if (typeof node.offset !== "string" || !/^\d+$/.test(node.offset)) {
          return { ok: false, path: resolved, code: "OUT_OF_BOUNDS", reason: `ASAR 空文件偏移非法：${rel}` };
        }
        offset = Number(node.offset);
      }

      const start = headerTotal + offset;
      const end = start + node.size;
      if (start < headerTotal || end > fileSize) {
        return {
          ok: false,
          path: resolved,
          code: "OUT_OF_BOUNDS",
          reason: `ASAR 文件数据段越界：${rel}（${start}..${end} > ${fileSize}）`,
        };
      }

      if (verifyPayload && node.integrity && typeof node.integrity === "object" && !Array.isArray(node.integrity)) {
        const integrity = node.integrity as { algorithm?: unknown; hash?: unknown };
        if (integrity.algorithm === "SHA256" && typeof integrity.hash === "string") {
          const actualHash = sha256Buffer(buf.subarray(start, end));
          if (actualHash !== integrity.hash.toLowerCase()) {
            return {
              ok: false,
              path: resolved,
              code: "PAYLOAD_INTEGRITY_MISMATCH",
              reason: `ASAR 内部文件摘要损坏：${rel}`,
            };
          }
          verifiedPayloadEntries += 1;
        }
      }
    }
    return null;
  };

  const err = walk(rootFiles as Record<string, unknown>, "", 0);
  if (err) return err;

  if (fileCount === 0) {
    return { ok: false, path: resolved, code: "EMPTY_ARCHIVE", reason: "ASAR 归档为空，缺少可执行入口文件" };
  }

  for (const required of opts.requiredEntries ?? []) {
    const normalized = required.replaceAll("\\", "/").replace(/^\/+/, "");
    if (!seenPaths.has(normalized)) {
      return {
        ok: false,
        path: resolved,
        code: "MISSING_REQUIRED_ENTRY",
        reason: `ASAR 缺少必需入口文件：${normalized}`,
      };
    }
  }

  return {
    ok: true,
    path: resolved,
    size: fileSize,
    sha256,
    headerSize,
    headerTotal,
    fileCount,
    verifiedPayloadEntries,
  };
}

export function detectDesktopPairLayout(
  rootDir: string,
  hint?: { exeRelPath?: string; asarRelPath?: string },
): {
  exeRelPath: string | null;
  asarRelPath: string | null;
  unpackedRelPath: string | null;
  bootAppRelPath: string | null;
} {
  const root = path.resolve(rootDir);
  const checkFile = (rel: string): string | null => {
    const full = resolveInside(root, rel);
    const st = lstatSafe(full);
    return st && !st.isSymbolicLink() && st.isFile() ? normalizeRelPath(rel) : null;
  };

  let exeRelPath: string | null = null;
  if (hint?.exeRelPath) {
    exeRelPath = checkFile(hint.exeRelPath);
  } else {
    for (const candidate of EXE_CANDIDATES) {
      const found = checkFile(candidate);
      if (found) {
        exeRelPath = found;
        break;
      }
    }
  }

  let asarRelPath: string | null = null;
  if (hint?.asarRelPath) {
    asarRelPath = checkFile(hint.asarRelPath);
  } else {
    for (const candidate of ASAR_CANDIDATES) {
      const found = checkFile(candidate);
      if (found) {
        asarRelPath = found;
        break;
      }
    }
  }

  let unpackedRelPath: string | null = null;
  let bootAppRelPath: string | null = null;
  if (asarRelPath) {
    const candidateUnpacked = `${asarRelPath}.unpacked`;
    const st = lstatSafe(resolveInside(root, candidateUnpacked));
    if (st && !st.isSymbolicLink() && st.isDirectory()) {
      unpackedRelPath = candidateUnpacked;
    }
    const candidateBootApp = asarRelPath.replace(/app\.asar$/, "app");
    if (candidateBootApp !== asarRelPath) {
      const bootStat = lstatSafe(resolveInside(root, candidateBootApp));
      if (bootStat && !bootStat.isSymbolicLink() && bootStat.isDirectory()) {
        bootAppRelPath = candidateBootApp;
      }
    }
  }

  return { exeRelPath, asarRelPath, unpackedRelPath, bootAppRelPath };
}

export function buildDesktopPairManifest(
  packageDir: string,
  opts: {
    version: string;
    platform?: "win32" | "darwin" | "linux";
    arch?: string;
    exeRelPath?: string;
    asarRelPath?: string;
  },
): DesktopPairManifest {
  const version = DesktopVersionId.parse(opts.version);
  const root = assertNotSourceDirectory(packageDir);
  const layout = detectDesktopPairLayout(root, { exeRelPath: opts.exeRelPath, asarRelPath: opts.asarRelPath });
  if (!layout.exeRelPath || !layout.asarRelPath) {
    throw new DesktopUpgradeError(
      400,
      "INCOMPLETE_DESKTOP_PAIR",
      "拒绝单文件升级：桌面升级包必须同时包含可执行文件与 resources/app.asar 成对文件",
      { exeRelPath: layout.exeRelPath, asarRelPath: layout.asarRelPath },
    );
  }
  const exeAbs = resolveInside(root, layout.exeRelPath);
  const asarAbs = resolveInside(root, layout.asarRelPath);
  const asarCheck = verifyAsarIntegrity(asarAbs);
  if (!asarCheck.ok) {
    throw new DesktopUpgradeError(400, "CORRUPT_CANDIDATE_ASAR", `候选升级包 ASAR 校验失败：${asarCheck.reason}`, {
      asarError: asarCheck,
    });
  }
  const exeInfo = sha256File(exeAbs);
  const unpacked = layout.unpackedRelPath
    ? {
        relPath: layout.unpackedRelPath,
        ...computeDirectoryTreeDigest(resolveInside(root, layout.unpackedRelPath)),
      }
    : undefined;
  const bootApp = layout.bootAppRelPath
    ? {
        relPath: layout.bootAppRelPath,
        ...computeDirectoryTreeDigest(resolveInside(root, layout.bootAppRelPath)),
      }
    : undefined;

  const platform =
    opts.platform ??
    (layout.exeRelPath.endsWith(".exe")
      ? "win32"
      : layout.exeRelPath.startsWith("Contents/")
        ? "darwin"
        : process.platform === "win32" || process.platform === "darwin" || process.platform === "linux"
          ? process.platform
          : "linux");

  return DesktopPairManifestSchema.parse({
    schemaVersion: 1,
    version,
    platform,
    arch: opts.arch ?? process.arch,
    exe: { relPath: layout.exeRelPath, size: exeInfo.size, sha256: exeInfo.sha256 },
    asar: { relPath: layout.asarRelPath, size: asarCheck.size, sha256: asarCheck.sha256 },
    ...(unpacked ? { unpacked } : {}),
    ...(bootApp ? { bootApp } : {}),
    createdAt: nowIso(),
  });
}

export function verifyDesktopPairPackage(
  packageDir: string,
  opts: {
    version?: string;
    exeRelPath?: string;
    asarRelPath?: string;
    manifest?: DesktopPairManifest;
    requiredAsarEntries?: string[];
  } = {},
): {
  manifest: DesktopPairManifest;
  asarCheck: Extract<AsarIntegrityResult, { ok: true }>;
} {
  const root = assertNotSourceDirectory(packageDir);
  const manifestFile = path.join(root, "desktop-pair-manifest.json");
  let expectedManifest = opts.manifest;
  if (!expectedManifest && lstatSafe(manifestFile)) {
    try {
      expectedManifest = DesktopPairManifestSchema.parse(JSON.parse(readRegularFileBytes(manifestFile).toString("utf8")));
    } catch (err) {
      throw new DesktopUpgradeError(
        400,
        "INVALID_MANIFEST",
        `升级包清单 desktop-pair-manifest.json 无效：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const layout = detectDesktopPairLayout(root, {
    exeRelPath: opts.exeRelPath ?? expectedManifest?.exe.relPath,
    asarRelPath: opts.asarRelPath ?? expectedManifest?.asar.relPath,
  });

  if (!layout.exeRelPath || !layout.asarRelPath) {
    throw new DesktopUpgradeError(
      400,
      "INCOMPLETE_DESKTOP_PAIR",
      "拒绝单文件替换：桌面升级包必须成对包含可执行文件与 resources/app.asar",
      { foundExe: layout.exeRelPath, foundAsar: layout.asarRelPath },
    );
  }

  const exeAbs = resolveInside(root, layout.exeRelPath);
  const asarAbs = resolveInside(root, layout.asarRelPath);
  const exeInfo = sha256File(exeAbs);
  const asarCheck = verifyAsarIntegrity(asarAbs, {
    expectedSize: expectedManifest?.asar.size,
    expectedSha256: expectedManifest?.asar.sha256,
    requiredEntries: opts.requiredAsarEntries,
  });

  if (!asarCheck.ok) {
    throw new DesktopUpgradeError(400, "CORRUPT_CANDIDATE_ASAR", `候选 app.asar 完整性校验失败：${asarCheck.reason}`, {
      asarError: asarCheck,
    });
  }

  if (expectedManifest) {
    if (opts.version && expectedManifest.version !== opts.version) {
      throw new DesktopUpgradeError(
        400,
        "VERSION_MISMATCH",
        `升级包版本号不匹配（期望 ${opts.version}，清单记录 ${expectedManifest.version}）`,
      );
    }
    if (exeInfo.size !== expectedManifest.exe.size || exeInfo.sha256 !== expectedManifest.exe.sha256) {
      throw new DesktopUpgradeError(400, "EXE_DIGEST_MISMATCH", "候选可执行文件 SHA-256 与清单不匹配");
    }
    if (expectedManifest.unpacked) {
      if (!layout.unpackedRelPath || layout.unpackedRelPath !== expectedManifest.unpacked.relPath) {
        throw new DesktopUpgradeError(400, "UNPACKED_MISSING", "候选升级包缺少清单声明的 app.asar.unpacked 目录");
      }
      const tree = computeDirectoryTreeDigest(resolveInside(root, layout.unpackedRelPath));
      if (tree.fileCount !== expectedManifest.unpacked.fileCount || tree.treeSha256 !== expectedManifest.unpacked.treeSha256) {
        throw new DesktopUpgradeError(400, "UNPACKED_DIGEST_MISMATCH", "候选 app.asar.unpacked 内容摘要与清单不匹配");
      }
    }
    if (expectedManifest.bootApp) {
      if (!layout.bootAppRelPath || layout.bootAppRelPath !== expectedManifest.bootApp.relPath) {
        throw new DesktopUpgradeError(400, "BOOT_APP_MISSING", "候选升级包缺少清单声明的外部引导层目录");
      }
      const tree = computeDirectoryTreeDigest(resolveInside(root, layout.bootAppRelPath));
      if (tree.fileCount !== expectedManifest.bootApp.fileCount || tree.treeSha256 !== expectedManifest.bootApp.treeSha256) {
        throw new DesktopUpgradeError(400, "BOOT_APP_DIGEST_MISMATCH", "候选外部引导层目录摘要与清单不匹配");
      }
    }
    return { manifest: expectedManifest, asarCheck };
  }

  const version = DesktopVersionId.parse(opts.version ?? "unlabeled");
  const unpacked = layout.unpackedRelPath
    ? {
        relPath: layout.unpackedRelPath,
        ...computeDirectoryTreeDigest(resolveInside(root, layout.unpackedRelPath)),
      }
    : undefined;
  const bootApp = layout.bootAppRelPath
    ? {
        relPath: layout.bootAppRelPath,
        ...computeDirectoryTreeDigest(resolveInside(root, layout.bootAppRelPath)),
      }
    : undefined;

  const manifest = DesktopPairManifestSchema.parse({
    schemaVersion: 1,
    version,
    platform: layout.exeRelPath.endsWith(".exe")
      ? "win32"
      : layout.exeRelPath.startsWith("Contents/")
        ? "darwin"
        : process.platform === "win32" || process.platform === "darwin" || process.platform === "linux"
          ? process.platform
          : "linux",
    arch: process.arch,
    exe: { relPath: layout.exeRelPath, size: exeInfo.size, sha256: exeInfo.sha256 },
    asar: { relPath: layout.asarRelPath, size: asarCheck.size, sha256: asarCheck.sha256 },
    ...(unpacked ? { unpacked } : {}),
    ...(bootApp ? { bootApp } : {}),
    createdAt: nowIso(),
  });
  return { manifest, asarCheck };
}

/**
 * D2 Occupancy / File Lock Detector.
 * Strictly read-only & non-destructive: NEVER terminates, signals, or modifies any process.
 * Traverses exe, resources/app.asar, and existing app.asar.unpacked files (SF-4) via rawFs (MF-1).
 */
export function detectDesktopFileLocks(
  installDir: string,
  opts: {
    dataDir?: string;
    exeRelPath?: string;
    asarRelPath?: string;
    currentPid?: number;
    allowSelfBinaryRename?: boolean;
    selfExecPath?: string;
    probeFileLock?: DesktopFileLockProbe;
  } = {},
): DesktopLockReport {
  const rfs = rawFs();
  const root = path.resolve(installDir);
  const blockers: DesktopLockBlocker[] = [];
  const checkedTargets: string[] = [];

  // 1. Check Syn desktop instance lock file (if another Syn desktop PID is live).
  if (opts.dataDir) {
    const lockPath = desktopInstanceLockPath(opts.dataDir);
    checkedTargets.push(lockPath);
    const lockStat = lstatSafe(lockPath);
    if (lockStat && lockStat.isFile()) {
      try {
        const parsed = JSON.parse(readRegularFileBytes(lockPath).toString("utf8")) as {
          pid?: unknown;
          installDir?: unknown;
        };
        const pid = typeof parsed.pid === "number" ? parsed.pid : NaN;
        const lockInstallDir = typeof parsed.installDir === "string" ? path.resolve(parsed.installDir) : null;
        const sameTarget = !lockInstallDir || lockInstallDir === root;
        if (sameTarget && Number.isSafeInteger(pid) && pid > 0 && pid !== opts.currentPid && isPidAlive(pid)) {
          blockers.push({
            kind: "instance_lock",
            target: lockPath,
            pid,
            detail: `检测到 Syn 桌面端进程（PID ${pid}）正在运行，请先关闭桌面端后再执行成对替换`,
          });
        }
      } catch {
        // Ignore malformed stale lock file; OS file checks below still apply.
      }
    }
  }

  // 2. Check paired executable & resources/app.asar writeability, intermediate symlinks, and file locks.
  let layout: ReturnType<typeof detectDesktopPairLayout>;
  try {
    layout = detectDesktopPairLayout(root, {
      exeRelPath: opts.exeRelPath,
      asarRelPath: opts.asarRelPath,
    });
  } catch (err) {
    if (err instanceof DesktopUpgradeError && err.code === "SYMLINK_FORBIDDEN") {
      blockers.push({ kind: "symlink_forbidden", target: root, detail: err.message });
      return { locked: true, blockers, checkedTargets, strategy: "close_desktop_and_retry" };
    }
    throw err;
  }

  const exeRel = opts.exeRelPath ?? layout.exeRelPath ?? (process.platform === "win32" ? "syn-v2.exe" : "syn-v2");
  const asarRel = opts.asarRelPath ?? layout.asarRelPath ?? "resources/app.asar";
  const targetRelPaths = [exeRel, asarRel];

  const selfExecReal =
    opts.allowSelfBinaryRename && process.platform !== "win32"
      ? realpathSafe(opts.selfExecPath ?? process.execPath)
      : null;

  const probeSingleFile = (full: string, displayRel: string, isRunningSelfPosixBinary = false) => {
    checkedTargets.push(full);
    const parent = path.dirname(full);
    const st = lstatSafe(full);

    if (st?.isSymbolicLink()) {
      blockers.push({
        kind: "symlink_forbidden",
        target: full,
        detail: `目标路径为符号链接，拒绝覆盖：${displayRel}`,
      });
      return;
    }

    if (opts.probeFileLock) {
      const probed = opts.probeFileLock(full);
      const isBusy = typeof probed === "boolean" ? probed : probed.busy;
      if (isBusy) {
        blockers.push({
          kind: "file_busy",
          target: full,
          detail:
            (typeof probed === "object" && probed.detail) ||
            `文件正被占用（D2 占用检测命中）：${displayRel}`,
        });
        return;
      }
    }

    if (lstatSafe(parent)?.isDirectory()) {
      try {
        rfs.accessSync(parent, fs.constants.W_OK);
      } catch {
        blockers.push({
          kind: "not_writable",
          target: parent,
          detail: `目标目录不可写：${path.relative(root, parent) || "."}`,
        });
        return;
      }
    }

    // MF-5: On POSIX, a running Safe Mode binary raises ETXTBSY on open(O_RDWR), even though
    // same-directory atomic renameSync replaces it cleanly once parent W_OK is verified.
    if (isRunningSelfPosixBinary) return;

    if (st && st.isFile()) {
      try {
        const fd = rfs.openSync(full, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0));
        rfs.closeSync(fd);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        const kind = code === "EBUSY" || code === "ETXTBSY" ? "file_busy" : "not_writable";
        blockers.push({
          kind,
          target: full,
          detail: `无法以读写模式打开目标文件（${code ?? "LOCKED"}）：${displayRel}`,
        });
      }
    }
  };

  for (const rel of targetRelPaths) {
    let full: string;
    try {
      full = resolveInside(root, rel);
    } catch (err) {
      blockers.push({
        kind: "symlink_forbidden",
        target: path.join(root, rel),
        detail: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    const isSelfPosixBinary = Boolean(selfExecReal && realpathSafe(full) === selfExecReal);
    probeSingleFile(full, rel, isSelfPosixBinary);
  }

  // SF-4: Also probe existing app.asar.unpacked native binaries/files upfront in D2.
  const unpackedRel = layout.unpackedRelPath ?? `${asarRel}.unpacked`;
  try {
    const unpackedFull = resolveInside(root, unpackedRel);
    const unpackedStat = lstatSafe(unpackedFull);
    if (unpackedStat?.isDirectory()) {
      let scanned = 0;
      const walkUnpacked = (dir: string, depth: number) => {
        if (depth > MAX_ASAR_DEPTH || scanned >= MAX_UNPACKED_LOCK_SCAN) return;
        for (const entry of rfs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (scanned >= MAX_UNPACKED_LOCK_SCAN) return;
          const child = path.join(dir, entry.name);
          const childStat = lstatSafe(child);
          const relDisplay = path.relative(root, child).split(path.sep).join("/");
          if (!childStat) continue;
          if (childStat.isSymbolicLink()) {
            blockers.push({
              kind: "symlink_forbidden",
              target: child,
              detail: `解包目录含符号链接，拒绝覆盖：${relDisplay}`,
            });
            continue;
          }
          if (childStat.isDirectory()) {
            walkUnpacked(child, depth + 1);
          } else if (childStat.isFile()) {
            scanned += 1;
            probeSingleFile(child, relDisplay, false);
          }
        }
      };
      walkUnpacked(unpackedFull, 0);
    }
  } catch (err) {
    blockers.push({
      kind: "symlink_forbidden",
      target: path.join(root, unpackedRel),
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  return {
    locked: blockers.length > 0,
    blockers,
    checkedTargets,
    strategy: blockers.length > 0 ? "close_desktop_and_retry" : "ready",
  };
}
