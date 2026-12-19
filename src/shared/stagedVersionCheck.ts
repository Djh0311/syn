import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { BACKEND_CORE_BUNDLES, BACKEND_OPTIONAL_BUNDLES } from "./releaseArtifacts";
import { inferBaselineVersion } from "./selfUpgrade";

const versionIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/)
  .refine(
    (v) => v.toLowerCase() !== "state.json" && !/[.\s]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(v),
    "版本号与保留路径冲突",
  );
const fileEntrySchema = z.object({
  size: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const stagedManifestSchema = z.object({
  version: versionIdSchema,
  files: z.record(z.enum(BACKEND_CORE_BUNDLES), fileEntrySchema),
  optionalFiles: z.object({ "codemode-worker.mjs": fileEntrySchema.optional() }).optional(),
});
const upgradeStateBriefSchema = z.object({
  activeVersion: versionIdSchema.nullable(),
  previousVersion: versionIdSchema.nullable(),
});

const SEMVER_CORE_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/i;

/** Returns true when `version` is semver `>= 0.3.8`, which strictly requires `codemode-worker.mjs`. */
export function isModernWorkerRequiredVersion(version: string): boolean {
  const match = SEMVER_CORE_RE.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (major !== 0) return major > 0;
  if (minor !== 3) return minor > 3;
  return patch >= 8;
}

export interface StagedCandidateFileReader {
  existsSync(filePath: string): boolean;
  readBytesIfRegularFile(filePath: string): Buffer | null;
  readTextIfExists(filePath: string): string | null;
}

export interface StagedCandidateCheckResult {
  ok: boolean;
  protected: boolean;
  canOverwrite: boolean;
  reasons: string[];
  missingFiles: string[];
  mismatchedFiles: string[];
  candidateMissingFiles: string[];
}

function present(filePath: string): boolean {
  return Boolean(fs.lstatSync(filePath, { throwIfNoEntry: false }));
}

function readRegularFileBytes(filePath: string): Buffer | null {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st || !st.isFile()) return null;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) return null;
    const bytes = fs.readFileSync(fd);
    return bytes.length > 0 ? bytes : null;
  } finally {
    fs.closeSync(fd);
  }
}

const defaultStagedCandidateReader: StagedCandidateFileReader = {
  existsSync: (filePath) => present(filePath),
  readBytesIfRegularFile: (filePath) => {
    try {
      return readRegularFileBytes(filePath);
    } catch (err) {
      console.warn(`[stagedVersionCheck] 读取文件失败 (${filePath}):`, err);
      return null;
    }
  },
  readTextIfExists: (filePath) => {
    try {
      const bytes = readRegularFileBytes(filePath);
      return bytes ? bytes.toString("utf8") : null;
    } catch (err) {
      console.warn(`[stagedVersionCheck] 读取文本失败 (${filePath}):`, err);
      return null;
    }
  },
};

function digestBytes(bytes: Buffer): { size: number; sha256: string } {
  return { size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/**
 * Verify that a source/candidate directory contains every non-empty regular bundle required for `version`.
 * For `>= 0.3.8`, `codemode-worker.mjs` is strictly mandatory alongside all core bundles.
 */
export function findMissingRequiredBundlesInDir(
  dir: string,
  version: string,
  reader?: StagedCandidateFileReader,
): string[] {
  const activeReader = reader ?? defaultStagedCandidateReader;
  const pathLib = reader === undefined ? path : path.posix;
  const resolvedDir = pathLib.resolve(dir);
  const required: readonly string[] = isModernWorkerRequiredVersion(version)
    ? [...BACKEND_CORE_BUNDLES, ...BACKEND_OPTIONAL_BUNDLES]
    : BACKEND_CORE_BUNDLES;
  const missing: string[] = [];
  for (const name of required) {
    if (!activeReader.readBytesIfRegularFile(pathLib.join(resolvedDir, name))) {
      missing.push(name);
    }
  }
  return missing;
}

/**
 * Inspect an already-staged `versions/<version>` directory against an optional candidate source directory
 * using the unified release artifact manifest (core + worker bundles).
 * For `>= 0.3.8`, `codemode-worker.mjs` is strictly mandatory regardless of whether either side declared it;
 * only `<= 0.3.7` tolerates its absence for legacy rollback compatibility.
 */
export function inspectStagedVersionAgainstCandidate(opts: {
  dataDir: string;
  version: string;
  candidateDir?: string;
  platform?: NodeJS.Platform;
  stateOverride?: { activeVersion: string | null; previousVersion?: string | null };
  reader?: StagedCandidateFileReader;
}): StagedCandidateCheckResult {
  const reader = opts.reader ?? defaultStagedCandidateReader;
  const usingDefaultReader = opts.reader === undefined;
  const pathLib = usingDefaultReader ? path : path.posix;
  const versionsRoot = pathLib.join(pathLib.resolve(opts.dataDir), "versions");
  const stagedDir = pathLib.join(versionsRoot, opts.version);
  const candidateDir = opts.candidateDir ? pathLib.resolve(opts.candidateDir) : undefined;
  const requireModernWorkers = isModernWorkerRequiredVersion(opts.version);

  let activeVersion: string | null = null;
  let previousVersion: string | null = null;
  if (opts.stateOverride) {
    activeVersion = opts.stateOverride.activeVersion;
    previousVersion = opts.stateOverride.previousVersion ?? null;
  } else {
    const stateRaw = reader.readTextIfExists(pathLib.join(versionsRoot, "state.json"));
    if (stateRaw) {
      try {
        const parsed = upgradeStateBriefSchema.safeParse(JSON.parse(stateRaw));
        if (parsed.success) {
          activeVersion = parsed.data.activeVersion;
          previousVersion = parsed.data.previousVersion;
        }
      } catch (err) {
        console.warn("[stagedVersionCheck] 解析 versions/state.json 失败:", err);
      }
    }
  }

  const baselineVersion = usingDefaultReader ? inferBaselineVersion(opts.dataDir, opts.platform) : null;
  const protectedVersions = [activeVersion, previousVersion, baselineVersion].filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  let isProtected = protectedVersions.includes(opts.version);
  if (!isProtected && usingDefaultReader && present(stagedDir)) {
    try {
      const targetReal = fs.realpathSync.native(stagedDir);
      isProtected = protectedVersions.some((v) => {
        const p = path.join(versionsRoot, v);
        return present(p) && fs.realpathSync.native(p) === targetReal;
      });
    } catch (err) {
      console.warn("[stagedVersionCheck] 解析暂存目录真实路径失败:", err);
      isProtected = true;
    }
  }

  const reasons: string[] = [];
  const missingFiles: string[] = [];
  const mismatchedFiles: string[] = [];
  const candidateMissingFiles: string[] = [];

  let stagedManifest: z.infer<typeof stagedManifestSchema> | undefined;
  const manifestRaw = reader.readTextIfExists(pathLib.join(stagedDir, "manifest.json"));
  if (manifestRaw !== null) {
    try {
      const parsed = stagedManifestSchema.safeParse(JSON.parse(manifestRaw));
      if (!parsed.success || parsed.data.version !== opts.version) {
        reasons.push("manifest.json 无效或版本号不匹配");
      } else {
        stagedManifest = parsed.data;
      }
    } catch (err) {
      console.warn("[stagedVersionCheck] manifest.json 解析失败:", err);
      reasons.push("manifest.json JSON 解析失败");
    }
  }

  for (const name of BACKEND_CORE_BUNDLES) {
    const stagedBytes = reader.readBytesIfRegularFile(pathLib.join(stagedDir, name));
    const candBytes = candidateDir ? reader.readBytesIfRegularFile(pathLib.join(candidateDir, name)) : null;
    if (candidateDir && !candBytes) {
      candidateMissingFiles.push(name);
    }
    if (!stagedBytes) {
      missingFiles.push(name);
      reasons.push(`已暂存目录缺少必需产物 ${name}`);
      continue;
    }
    const stagedDigest = digestBytes(stagedBytes);
    if (stagedManifest) {
      const expected = stagedManifest.files[name];
      if (expected.size !== stagedDigest.size || expected.sha256 !== stagedDigest.sha256) {
        mismatchedFiles.push(name);
        reasons.push(`${name} 与 manifest.json 摘要不一致`);
        continue;
      }
    }
    if (candBytes) {
      const candDigest = digestBytes(candBytes);
      if (candDigest.size !== stagedDigest.size || candDigest.sha256 !== stagedDigest.sha256) {
        mismatchedFiles.push(name);
        reasons.push(`${name} 与候选包摘要不一致`);
      }
    }
  }

  for (const name of BACKEND_OPTIONAL_BUNDLES) {
    const stagedBytes = reader.readBytesIfRegularFile(pathLib.join(stagedDir, name));
    const candBytes = candidateDir ? reader.readBytesIfRegularFile(pathLib.join(candidateDir, name)) : null;
    const expectedEntry = stagedManifest?.optionalFiles?.[name];

    if (requireModernWorkers) {
      if (candidateDir && !candBytes) {
        candidateMissingFiles.push(name);
      }
      if (!stagedBytes) {
        missingFiles.push(name);
        reasons.push(
          candBytes
            ? `候选包包含 ${name}，但已暂存目录缺失该文件`
            : candidateDir
              ? `目标版本 ${opts.version} (>=0.3.8) 强制要求 ${name}，但已暂存目录与候选包均缺失或为空`
              : `目标版本 ${opts.version} (>=0.3.8) 强制要求 ${name}，但已暂存目录缺失或为空`,
        );
        continue;
      }
      const stagedDigest = digestBytes(stagedBytes);
      if (
        stagedManifest &&
        (!expectedEntry || expectedEntry.size !== stagedDigest.size || expectedEntry.sha256 !== stagedDigest.sha256)
      ) {
        mismatchedFiles.push(name);
        reasons.push(`manifest.json 未登记或摘要不匹配必需产物 ${name}`);
        continue;
      }
      if (candBytes) {
        const candDigest = digestBytes(candBytes);
        if (candDigest.size !== stagedDigest.size || candDigest.sha256 !== stagedDigest.sha256) {
          mismatchedFiles.push(name);
          reasons.push(`${name} 与候选包摘要不一致`);
        }
      }
      continue;
    }

    if (candBytes) {
      if (!stagedBytes) {
        missingFiles.push(name);
        reasons.push(`候选包包含 ${name}，但已暂存目录缺失该文件`);
        continue;
      }
      const stagedDigest = digestBytes(stagedBytes);
      const candDigest = digestBytes(candBytes);
      if (candDigest.size !== stagedDigest.size || candDigest.sha256 !== stagedDigest.sha256) {
        mismatchedFiles.push(name);
        reasons.push(`${name} 与候选包摘要不一致`);
        continue;
      }
      if (
        stagedManifest &&
        (!expectedEntry || expectedEntry.size !== stagedDigest.size || expectedEntry.sha256 !== stagedDigest.sha256)
      ) {
        mismatchedFiles.push(name);
        reasons.push(`manifest.json 未登记或摘要不匹配 ${name}`);
      }
    } else if (expectedEntry) {
      if (!stagedBytes) {
        missingFiles.push(name);
        reasons.push(`manifest.json 已声明 ${name} 但文件缺失`);
        continue;
      }
      const stagedDigest = digestBytes(stagedBytes);
      if (expectedEntry.size !== stagedDigest.size || expectedEntry.sha256 !== stagedDigest.sha256) {
        mismatchedFiles.push(name);
        reasons.push(`${name} 与 manifest.json 摘要不一致`);
      }
    }
  }

  return {
    ok: reasons.length === 0,
    protected: isProtected,
    canOverwrite: !isProtected && activeVersion !== null && Boolean(candidateDir) && candidateMissingFiles.length === 0,
    reasons,
    missingFiles,
    mismatchedFiles,
    candidateMissingFiles,
  };
}
