import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const GLOBAL_RULES_BEGIN_MARKER = "<!-- SYN-GLOBAL-RULES:BEGIN -->";
export const GLOBAL_RULES_END_MARKER = "<!-- SYN-GLOBAL-RULES:END -->";
/** Legacy/uninitialized fallback path; once CURRENT.json exists, `revisions/<currentRev>/global-rules.md` is the sole canonical source. */
export const GLOBAL_RULES_REL_PATH = "modules/config/global-rules.md";
export const ALLOWED_GLOBAL_RULE_FILENAMES = new Set(["GEMINI.md", "CLAUDE.md", "AGENTS.md"]);

/** Clean Layer-2 default global baseline template (free of retired Poracode text). */
export const DEFAULT_GLOBAL_RULES_MD = [
  "# Syn 全局通用底线",
  "",
  "- **以本人最新原话为准**：同一议题前后变化时一律执行最新拍板与要求；长消息先回读完整原话再动工。",
  "- **真证据验收**：所有完成结论必须建立在实际运行输出、文件路径与验证结果之上，禁止口头自述或跳过校验。",
  "- **不干扰现网服务与数据**：严禁擅自杀死、重启现网托管内核/网关/桌面宿主进程，严禁误写真实用户数据目录。",
  "- **防 SSD 写放大**：会产生大量输出的构建、全量测试与批量任务先重定向到临时日志文件，仅读取末尾摘要。",
].join("\n");

const MAX_SYMLINK_HOPS = 16;

export type GlobalRuleCliKind = "gemini" | "agy" | "claude" | "codex" | "custom";

export interface GlobalRuleTargetSpec {
  id: string;
  cli: GlobalRuleCliKind;
  path: string;
}

export interface CanonicalRuleTarget {
  targetPath: string;
  canonicalPath: string;
  isSymlink: boolean;
  symlinkTarget?: string;
}

export type MergeManagedGlobalRulesResult =
  | { ok: true; nextContent: string; changed: boolean }
  | { ok: false; code: "MALFORMED_MANAGED_BLOCK" | "INVALID_RULES_BODY"; error: string };

export interface GlobalRulesDistributeOptions {
  sourceContent?: string;
  sourcePath?: string;
  dataDir?: string;
  targets: GlobalRuleTargetSpec[];
  dryRun?: boolean;
  enforceRuleFileNames?: boolean;
}

export interface DistributedRuleWriteRecord { canonicalPath: string; targetIds: string[]; created: boolean; bytes: number; }
export interface DistributedRuleSkipRecord { canonicalPath: string; targetIds: string[]; existed: boolean; }
export interface DeduplicatedSymlinkRecord { targetId: string; cli: GlobalRuleCliKind; targetPath: string; canonicalPath: string; symlinkTarget?: string; }
export interface DistributedRuleErrorRecord { canonicalPath: string; targetIds: string[]; code: string; error: string; }

export interface GlobalRulesDistributeResult {
  dryRun: boolean;
  sourceSha256: string;
  totalTargets: number;
  uniqueCanonicalTargets: number;
  written: DistributedRuleWriteRecord[];
  skippedUnchanged: DistributedRuleSkipRecord[];
  deduplicatedSymlinks: DeduplicatedSymlinkRecord[];
  errors: DistributedRuleErrorRecord[];
}

export type RetiredRuleAction = "auto_strip" | "manual_review";
export interface RetiredRulePattern { id: string; label: string; pattern: RegExp; action: RetiredRuleAction; reason: string; }
export interface RetiredRuleFinding { lineNumber: number; patternId: string; classification: "retired_rule_text"; action: RetiredRuleAction; line: string; reason: string; }
export interface RetiredRuleAuditReport { totalLines: number; matchedLines: number; autoStripLines: number; manualReviewLines: number; hasRetiredRules: boolean; findings: RetiredRuleFinding[]; activeCodeRetentionCount: number; }
export interface ActiveCodeRetentionEntry { category: "runtime_host_protection" | "legacy_bridge_and_compat" | "test_and_verification"; paths: readonly string[]; reason: string; }

export const RETIRED_GLOBAL_RULE_PATTERNS: readonly RetiredRulePattern[] = [
  {
    id: "poracode-host-process",
    label: "Poracode host process prohibition",
    pattern: /(?:(?:禁止|严禁|不得|不要)[^\n]{0,40}?(?:杀死|杀掉|强杀|重启|关闭|停止|干扰)|(?:never|do\s+not|forbid|prohibit)[^\n]{0,40}?(?:kill|terminate|stop|restart|interfere))[^\n]*\bPoracode(?:\.exe)?|\bPoracode\.exe\b[^\n]{0,40}?(?:kill\s*ban|禁止|严禁|闪退|强杀|宿主)/i,
    action: "auto_strip",
    reason: "Poracode desktop host prohibition rule is retired from global prompt markdown after Syn v2 migration.",
  },
  {
    id: "poracode-taskkill-rule",
    label: "Poracode taskkill command example",
    pattern: /(?:taskkill\s+\/IM\s+Poracode(?:\.exe)?|Stop-Process\b[^\n]*\bPoracode(?:\.exe)?)/i,
    action: "auto_strip",
    reason: "Legacy Windows taskkill/Stop-Process example targeting Poracode.exe is retired from global rules text.",
  },
  {
    id: "poracode-2026-08-incident",
    label: "2026-08 Poracode incident note",
    pattern: /2026-08[^\n]*\bPoracode\b|\bPoracode\b[^\n]*2026-08/i,
    action: "auto_strip",
    reason: "Historical 2026-08 Poracode incident note is retired from global rules text.",
  },
  {
    id: "poracode-generic-rule",
    label: "Generic Poracode reference in global rules",
    pattern: /\bporacode\b/i,
    action: "manual_review",
    reason: "Generic Poracode mention in global rule markdown requires manual review; active host protection lives in code.",
  },
] as const;

/**
 * Verified active code references to Poracode in `src/` and `scripts/` that MUST NOT be mechanically deleted.
 * Global rules cleanup only touches markdown text, never these runtime/bridge/verification modules.
 */
export const PORACODE_ACTIVE_CODE_RETENTION_LIST: readonly ActiveCodeRetentionEntry[] = [
  {
    category: "runtime_host_protection",
    paths: [
      "src/infra/gateway/gavelGate.ts",
      "src/kernel/modules/router.ts", // L757: assertNotKillingPoracodeHost on write routes
      "src/kernel/modules/routerGavel.ts", // L118,122,197: assertNotKillingPoracodeHost on ops/stdio/verify
      "src/kernel/toolbox.ts",
      "src/kernel/ops/serviceActions.ts",
      "src/kernel/harness/projectVerifyStore.ts",
      "src/main/winUpdaterHandoff.ts",
      "src/kernel/upgrade/wslUpdater.ts",
      "src/kernel/upgrade/macUpdater.ts",
      "src/shared/serviceUnit.ts",
    ],
    reason: "Active host-process and state.sqlite safety gates preventing accidental kill/overwrite of Windows/WSL/macOS hosts (including assertNotKillingPoracodeHost at src/kernel/modules/router.ts:757 on write routes and src/kernel/modules/routerGavel.ts:118,122,197 on ops/stdio/verify).",
  },
  {
    category: "legacy_bridge_and_compat",
    paths: [
      "src/adapters/external-bridges/poracodeBridge.ts",
      "src/adapters/external-bridges/winWslPaths.ts",
      "src/kernel/ops/schedulesTable.ts",
      "src/kernel/ops/scanner.ts",
      "src/kernel/ops/devStateCollectors.ts",
      "src/kernel/modules/machinesOpsRead.ts",
      "src/renderer/widgets/opsHumanize.ts",
      "src/shared/protocol/ops.ts",
    ],
    reason: "Read-only legacy `.poracode/state.sqlite` schedule bridge, Windows path resolver, and ops inventory compatibility.",
  },
  {
    category: "test_and_verification",
    paths: [
      "scripts/syn-release.mjs",
      "scripts/verify-v026-agy-zero-failover.mjs",
      "scripts/verify-v026-block3-cdp.mjs",
      "src/infra/s1-infra.test.ts",
      "src/kernel/gateway/agentAutoUpdater.test.ts",
    ],
    reason: "Regression tests and release/CDP verification suites covering host protection and router fixtures.",
  },
] as const;

function makeCodedError(message: string, code: string, cause?: unknown): Error & { code: string } {
  const err = new Error(message, cause !== undefined ? { cause } : undefined) as Error & { code: string };
  err.code = code;
  return err;
}

function normalizeAndValidateRulesBody(rulesBody: string): { ok: true; normalized: string } | { ok: false; error: string } {
  const normalized = rulesBody.replace(/\r\n/g, "\n").trim();
  if (!normalized) return { ok: false, error: "Global rules body must not be empty." };
  if (normalized.includes(GLOBAL_RULES_BEGIN_MARKER) || normalized.includes(GLOBAL_RULES_END_MARKER)) {
    return {
      ok: false,
      error: `Global rules body must not contain managed markers (${GLOBAL_RULES_BEGIN_MARKER} / ${GLOBAL_RULES_END_MARKER}).`,
    };
  }
  return { ok: true, normalized };
}

function findAllIndices(haystack: string, needle: string): number[] {
  const indices: number[] = [];
  for (let cursor = 0; cursor <= haystack.length; ) {
    const found = haystack.indexOf(needle, cursor);
    if (found === -1) break;
    indices.push(found);
    cursor = found + needle.length;
  }
  return indices;
}

export function renderManagedGlobalRulesBlock(rulesBody: string): string {
  const checked = normalizeAndValidateRulesBody(rulesBody);
  if (!checked.ok) throw makeCodedError(checked.error, "INVALID_RULES_BODY");
  return `${GLOBAL_RULES_BEGIN_MARKER}\n${checked.normalized}\n${GLOBAL_RULES_END_MARKER}`;
}

export function mergeManagedGlobalRulesContent(existingContent: string | null, rulesBody: string): MergeManagedGlobalRulesResult {
  const normalizedBody = rulesBody.replace(/\r\n/g, "\n").trim();

  // Empty rules body = clear ONLY the managed marker block while preserving all user-authored text & symlinks.
  if (!normalizedBody) {
    if (existingContent === null || existingContent.length === 0) {
      return { ok: true, nextContent: "", changed: false };
    }
    const beginIndices = findAllIndices(existingContent, GLOBAL_RULES_BEGIN_MARKER);
    const endIndices = findAllIndices(existingContent, GLOBAL_RULES_END_MARKER);
    if (beginIndices.length === 0 && endIndices.length === 0) {
      return { ok: true, nextContent: existingContent, changed: false };
    }
    if (beginIndices.length === 1 && endIndices.length === 1 && beginIndices[0]! < endIndices[0]!) {
      const before = existingContent.slice(0, beginIndices[0]!).replace(/[ \t]*\r?\n[ \t]*$/, "\n");
      const after = existingContent.slice(endIndices[0]! + GLOBAL_RULES_END_MARKER.length).replace(/^[ \t]*\r?\n/, "");
      const joined =
        before.trim().length === 0
          ? after.replace(/^\r?\n+/, "")
          : after.trim().length === 0
            ? before.replace(/\r?\n+$/, "\n")
            : `${before.replace(/\r?\n+$/, "")}\n\n${after.replace(/^\r?\n+/, "")}`;
      return { ok: true, nextContent: joined, changed: joined !== existingContent };
    }
    return {
      ok: false,
      code: "MALFORMED_MANAGED_BLOCK",
      error: `Malformed managed global-rules block (beginCount=${beginIndices.length}, endCount=${endIndices.length}).`,
    };
  }

  const checked = normalizeAndValidateRulesBody(rulesBody);
  if (!checked.ok) return { ok: false, code: "INVALID_RULES_BODY", error: checked.error };
  const block = `${GLOBAL_RULES_BEGIN_MARKER}\n${checked.normalized}\n${GLOBAL_RULES_END_MARKER}`;

  if (existingContent === null || existingContent.length === 0) {
    return { ok: true, nextContent: `${block}\n`, changed: true };
  }

  const beginIndices = findAllIndices(existingContent, GLOBAL_RULES_BEGIN_MARKER);
  const endIndices = findAllIndices(existingContent, GLOBAL_RULES_END_MARKER);

  if (beginIndices.length === 0 && endIndices.length === 0) {
    const sep = existingContent.endsWith("\n\n") || existingContent.endsWith("\r\n\r\n") ? "" : existingContent.endsWith("\n") ? "\n" : "\n\n";
    const nextContent = `${existingContent}${sep}${block}\n`;
    return { ok: true, nextContent, changed: nextContent !== existingContent };
  }

  if (beginIndices.length === 1 && endIndices.length === 1 && beginIndices[0]! < endIndices[0]!) {
    const nextContent = `${existingContent.slice(0, beginIndices[0]!)}${block}${existingContent.slice(endIndices[0]! + GLOBAL_RULES_END_MARKER.length)}`;
    return { ok: true, nextContent, changed: nextContent !== existingContent };
  }

  return {
    ok: false,
    code: "MALFORMED_MANAGED_BLOCK",
    error: `Malformed managed global-rules block (beginCount=${beginIndices.length}, endCount=${endIndices.length}).`,
  };
}

function splitRawPathSegments(p: string): string[] {
  return p.split(/[\\/]+/).filter((seg) => seg.length > 0);
}

function resolvePathAllowingMissing(inputPath: string): string {
  let resolved: string;
  let queue: string[];
  if (path.isAbsolute(inputPath)) {
    const root = path.parse(inputPath).root;
    resolved = root;
    queue = splitRawPathSegments(inputPath.slice(root.length));
  } else {
    resolved = fs.realpathSync(process.cwd());
    queue = splitRawPathSegments(inputPath);
  }

  let hops = 0;
  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === ".") continue;
    if (seg === "..") {
      resolved = path.dirname(resolved);
      continue;
    }
    const candidate = path.join(resolved, seg);
    const lst = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!lst) {
      resolved = candidate;
      continue;
    }
    if (lst.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        throw makeCodedError(`Symlink chain exceeded ${MAX_SYMLINK_HOPS} hops for ${path.resolve(inputPath)}`, "ELOOP");
      }
      const linkTarget = fs.readlinkSync(candidate);
      if (path.isAbsolute(linkTarget)) {
        const linkRoot = path.parse(linkTarget).root;
        resolved = linkRoot;
        queue = [...splitRawPathSegments(linkTarget.slice(linkRoot.length)), ...queue];
      } else {
        // Resolve relative symlink hops against the canonical realpath of the symlink's parent directory.
        const realParent = fs.realpathSync(path.dirname(candidate));
        resolved = realParent;
        queue = [...splitRawPathSegments(linkTarget), ...queue];
      }
      continue;
    }
    resolved = candidate;
  }
  return resolved;
}

export function resolveCanonicalRuleTarget(targetPath: string): CanonicalRuleTarget {
  const normalizedTarget = path.resolve(targetPath);
  const lst = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  const isSymlink = Boolean(lst?.isSymbolicLink());
  const symlinkTarget = isSymlink ? fs.readlinkSync(targetPath) : undefined;

  try {
    const real = fs.realpathSync(targetPath);
    return isSymlink
      ? { targetPath: normalizedTarget, canonicalPath: real, isSymlink: true, symlinkTarget }
      : { targetPath: normalizedTarget, canonicalPath: real, isSymlink: false };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
  }

  const canonicalPath = resolvePathAllowingMissing(targetPath);
  return isSymlink
    ? { targetPath: normalizedTarget, canonicalPath, isSymlink: true, symlinkTarget }
    : { targetPath: normalizedTarget, canonicalPath, isSymlink: false };
}

export function discoverGlobalRuleTargets(
  homeDir: string,
  opts?: { agyHomesDir?: string; skippedMissingAgyLinks?: string[] },
): GlobalRuleTargetSpec[] {
  if (!homeDir || !homeDir.trim()) throw makeCodedError("homeDir must be an explicit non-empty path.", "INVALID_HOME_DIR");
  const resolvedHome = path.resolve(homeDir);
  const agyHomesDir = path.resolve(opts?.agyHomesDir ?? path.join(resolvedHome, ".local", "state", "lenny", "agy-cli-homes"));
  const targets: GlobalRuleTargetSpec[] = [{ id: "gemini-root", cli: "gemini", path: path.join(resolvedHome, ".gemini", "GEMINI.md") }];

  try {
    const entries = fs.readdirSync(agyHomesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const entryPath = path.join(agyHomesDir, entry.name);
      try {
        const isDir = entry.isDirectory() || (entry.isSymbolicLink() && Boolean(fs.statSync(entryPath, { throwIfNoEntry: false })?.isDirectory()));
        if (!isDir) continue;
        const dotGeminiDir = path.join(entryPath, ".gemini");
        const geminiMdPath = path.join(dotGeminiDir, "GEMINI.md");
        if (fs.lstatSync(geminiMdPath, { throwIfNoEntry: false })) {
          targets.push({ id: `agy-home:${entry.name}`, cli: "agy", path: geminiMdPath });
        } else if (opts?.skippedMissingAgyLinks && fs.statSync(dotGeminiDir, { throwIfNoEntry: false })?.isDirectory()) {
          opts.skippedMissingAgyLinks.push(geminiMdPath);
        }
      } catch (entryErr) {
        console.warn("[globalRulesDistribute] inspect agy account home failed, skipping:", entryPath, entryErr);
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") console.warn("[globalRulesDistribute] scan agyHomesDir failed:", agyHomesDir, err);
  }

  targets.push(
    { id: "claude-root", cli: "claude", path: path.join(resolvedHome, ".claude", "CLAUDE.md") },
    { id: "codex-root", cli: "codex", path: path.join(resolvedHome, ".codex", "AGENTS.md") },
  );
  return targets;
}

function readSafeConfigFile(configRoot: string, realConfigRoot: string, relSegments: string[]): string | null {
  let dirCursor = configRoot;
  for (let i = 0; i < relSegments.length - 1; i += 1) {
    dirCursor = path.join(dirCursor, relSegments[i]!);
    const dirLst = fs.lstatSync(dirCursor, { throwIfNoEntry: false });
    if (!dirLst) return null;
    if (dirLst.isSymbolicLink()) {
      throw makeCodedError(`Refusing symlinked unified config directory: ${dirCursor}`, "GLOBAL_RULES_SYMLINK_FORBIDDEN");
    }
    if (!dirLst.isDirectory()) return null;
  }

  const filePath = path.join(configRoot, ...relSegments);
  const lst = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!lst) return null;
  if (lst.isSymbolicLink()) {
    throw makeCodedError(`Refusing symlinked unified config file: ${filePath}`, "GLOBAL_RULES_SYMLINK_FORBIDDEN");
  }
  if (!lst.isFile()) {
    throw makeCodedError(`Unified config file is not a regular file: ${filePath}`, "GLOBAL_RULES_INVALID_SOURCE");
  }

  const realFile = fs.realpathSync(filePath);
  const rel = path.relative(realConfigRoot, realFile);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw makeCodedError(`Unified config file escapes modules/config: ${filePath}`, "GLOBAL_RULES_SYMLINK_FORBIDDEN");
  }

  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    if (code === "ELOOP") {
      throw makeCodedError(`Refusing symlinked unified config file: ${filePath}`, "GLOBAL_RULES_SYMLINK_FORBIDDEN", err);
    }
    throw err;
  }
  try {
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Reads global rules from the sole canonical committed revision (`revisions/<currentRev>/global-rules.md`).
 * Falls back to top-level `modules/config/global-rules.md` ONLY when `CURRENT.json` does not exist yet.
 */
export function readGlobalRulesSource(dataDir: string): string | null {
  if (!dataDir || !dataDir.trim()) return null;
  const configRoot = path.join(path.resolve(dataDir), "modules", "config");
  let rootLst: fs.Stats | undefined;
  try {
    rootLst = fs.lstatSync(configRoot, { throwIfNoEntry: false });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOTDIR") return null;
    throw err;
  }
  if (!rootLst) return null;
  if (rootLst.isSymbolicLink()) {
    throw makeCodedError(`Refusing symlinked unified config directory: ${configRoot}`, "GLOBAL_RULES_SYMLINK_FORBIDDEN");
  }
  if (!rootLst.isDirectory()) return null;
  const realConfigRoot = fs.realpathSync(configRoot);

  const currentRaw = readSafeConfigFile(configRoot, realConfigRoot, ["CURRENT.json"]);
  if (currentRaw !== null) {
    let currentRev: number | null = null;
    try {
      const parsed = JSON.parse(currentRaw) as { currentRev?: unknown };
      if (parsed && typeof parsed === "object" && typeof parsed.currentRev === "number" && Number.isInteger(parsed.currentRev) && parsed.currentRev > 0) {
        currentRev = parsed.currentRev;
      }
    } catch (err) {
      throw makeCodedError(
        `Failed to parse committed unified config CURRENT.json: ${err instanceof Error ? err.message : String(err)}`,
        "GLOBAL_RULES_SNAPSHOT_MISSING",
        err,
      );
    }
    if (currentRev === null) {
      throw makeCodedError(
        `Invalid currentRev in committed unified config CURRENT.json`,
        "GLOBAL_RULES_SNAPSHOT_MISSING",
      );
    }
    const revRaw = readSafeConfigFile(configRoot, realConfigRoot, ["revisions", String(currentRev), "global-rules.md"]);
    if (revRaw === null) {
      throw makeCodedError(
        `Committed unified config revision ${currentRev} is missing global-rules.md`,
        "GLOBAL_RULES_SNAPSHOT_MISSING",
      );
    }
    const trimmed = revRaw.trim();
    return trimmed;
  }

  const standaloneRaw = readSafeConfigFile(configRoot, realConfigRoot, ["global-rules.md"]);
  if (standaloneRaw === null) return null;
  const trimmed = standaloneRaw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function writeFileAtomically(canonicalPath: string, content: string, existingMode?: number): void {
  const dir = path.dirname(canonicalPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.syn-global-rules-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    const targetMode = existingMode !== undefined ? existingMode & 0o777 : 0o644;
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: existingMode !== undefined ? 0o600 : 0o644, flag: "wx" });
    if (existingMode !== undefined) {
      fs.chmodSync(tmpPath, targetMode);
    }
    fs.renameSync(tmpPath, canonicalPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch (cleanupErr) {
      console.warn("[globalRulesDistribute] cleanup temp file failed:", tmpPath, cleanupErr);
    }
    throw err;
  }
}

function resolveDistributeSource(options: GlobalRulesDistributeOptions): { ok: true; content: string; cleared: boolean } | { ok: false; code: string; error: string } {
  let raw: string | null = null;
  let allowClear = false;
  if (options.sourceContent !== undefined) {
    raw = options.sourceContent;
    allowClear = raw.trim().length === 0;
  } else if (options.sourcePath !== undefined) {
    try {
      raw = fs.readFileSync(options.sourcePath, "utf8");
      allowClear = raw.trim().length === 0;
    } catch (err) {
      return { ok: false, code: "SOURCE_READ_FAILED", error: err instanceof Error ? err.message : String(err) };
    }
  } else if (options.dataDir !== undefined) {
    try {
      raw = readGlobalRulesSource(options.dataDir);
      allowClear = raw !== null && raw.trim().length === 0;
    } catch (err) {
      return {
        ok: false,
        code: (err as { code?: string })?.code ?? "SOURCE_READ_FAILED",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  if (raw === null) return { ok: false, code: "SOURCE_NOT_FOUND", error: "Global rules source is missing or empty." };
  if (allowClear) return { ok: true, content: "", cleared: true };
  const checked = normalizeAndValidateRulesBody(raw);
  return checked.ok ? { ok: true, content: checked.normalized, cleared: false } : { ok: false, code: "INVALID_RULES_BODY", error: checked.error };
}

export function distributeGlobalRules(options: GlobalRulesDistributeOptions): GlobalRulesDistributeResult {
  const dryRun = Boolean(options.dryRun);
  const written: DistributedRuleWriteRecord[] = [];
  const skippedUnchanged: DistributedRuleSkipRecord[] = [];
  const deduplicatedSymlinks: DeduplicatedSymlinkRecord[] = [];
  const errors: DistributedRuleErrorRecord[] = [];

  const resolvedSource = resolveDistributeSource(options);
  if (!resolvedSource.ok) {
    errors.push({ canonicalPath: options.sourcePath ? path.resolve(options.sourcePath) : "", targetIds: [], code: resolvedSource.code, error: resolvedSource.error });
    return { dryRun, sourceSha256: "", totalTargets: options.targets.length, uniqueCanonicalTargets: 0, written, skippedUnchanged, deduplicatedSymlinks, errors };
  }

  const sourceSha256 = createHash("sha256").update(resolvedSource.content, "utf8").digest("hex");
  const groups = new Map<string, GlobalRuleTargetSpec[]>();

  for (const spec of options.targets) {
    let resolved: CanonicalRuleTarget;
    try {
      resolved = resolveCanonicalRuleTarget(spec.path);
    } catch (err) {
      errors.push({ canonicalPath: path.resolve(spec.path), targetIds: [spec.id], code: (err as { code?: string })?.code ?? "RESOLVE_TARGET_FAILED", error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    if (resolved.isSymlink) {
      deduplicatedSymlinks.push({ targetId: spec.id, cli: spec.cli, targetPath: resolved.targetPath, canonicalPath: resolved.canonicalPath, symlinkTarget: resolved.symlinkTarget });
    }
    const existingGroup = groups.get(resolved.canonicalPath);
    if (existingGroup) existingGroup.push(spec);
    else groups.set(resolved.canonicalPath, [spec]);
  }

  for (const [canonicalPath, groupSpecs] of groups) {
    const targetIds = groupSpecs.map((s) => s.id);
    if (options.enforceRuleFileNames && !ALLOWED_GLOBAL_RULE_FILENAMES.has(path.basename(canonicalPath))) {
      errors.push({
        canonicalPath,
        targetIds,
        code: "DISALLOWED_TARGET_FILENAME",
        error: `Refusing to write to disallowed rule filename "${path.basename(canonicalPath)}" (${canonicalPath}); expected one of GEMINI.md, CLAUDE.md, AGENTS.md.`,
      });
      continue;
    }
    let lst: fs.Stats | undefined;
    try {
      lst = fs.lstatSync(canonicalPath, { throwIfNoEntry: false });
    } catch (err) {
      errors.push({
        canonicalPath,
        targetIds,
        code: (err as { code?: string })?.code ?? "STAT_TARGET_FAILED",
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (lst?.isSymbolicLink()) {
      errors.push({ canonicalPath, targetIds, code: "CANONICAL_PATH_IS_SYMLINK", error: `Refusing to write directly to symlink path: ${canonicalPath}` });
      continue;
    }
    let existingContent: string | null = null;
    if (lst) {
      if (!lst.isFile()) {
        errors.push({ canonicalPath, targetIds, code: "TARGET_NOT_REGULAR_FILE", error: `Target path exists and is not a regular file: ${canonicalPath}` });
        continue;
      }
      try {
        existingContent = fs.readFileSync(canonicalPath, "utf8");
      } catch (err) {
        errors.push({ canonicalPath, targetIds, code: (err as { code?: string })?.code ?? "READ_TARGET_FAILED", error: err instanceof Error ? err.message : String(err) });
        continue;
      }
    }

    const merged = mergeManagedGlobalRulesContent(existingContent, resolvedSource.content);
    if (!merged.ok) {
      errors.push({ canonicalPath, targetIds, code: merged.code, error: merged.error });
      continue;
    }
    if (!merged.changed) {
      skippedUnchanged.push({ canonicalPath, targetIds, existed: existingContent !== null });
      continue;
    }
    if (resolvedSource.cleared && existingContent === null) {
      skippedUnchanged.push({ canonicalPath, targetIds, existed: false });
      continue;
    }
    if (!dryRun) {
      try {
        writeFileAtomically(canonicalPath, merged.nextContent, lst?.mode);
      } catch (err) {
        errors.push({ canonicalPath, targetIds, code: (err as { code?: string })?.code ?? "WRITE_TARGET_FAILED", error: err instanceof Error ? err.message : String(err) });
        continue;
      }
    }
    written.push({ canonicalPath, targetIds, created: existingContent === null, bytes: Buffer.byteLength(merged.nextContent, "utf8") });
  }

  return { dryRun, sourceSha256, totalTargets: options.targets.length, uniqueCanonicalTargets: groups.size, written, skippedUnchanged, deduplicatedSymlinks, errors };
}

/**
 * Best-effort safe automatic distribution of committed `global-rules.md` to CLI rule files
 * on commit, rollback, or secondary-node reconnect.
 *
 * Safety guardrails:
 * - Never touches the host's real home directory during unit/integration test runs unless
 *   an explicit `homeDir` or `SYN_GLOBAL_RULES_HOME_DIR` is provided.
 * - Preserves AGY symlinks via canonical deduplication and enforces rule filenames.
 * - On empty rules, clears ONLY the managed block while preserving user-authored content.
 */
export function autoDistributeGlobalRulesBestEffort(
  dataDir: string,
  opts?: { homeDir?: string; agyHomesDir?: string; dryRun?: boolean },
): GlobalRulesDistributeResult | null {
  if (process.env.SYN_DISABLE_AUTO_GLOBAL_RULES_DISTRIBUTE === "1") return null;
  const explicitHome = opts?.homeDir?.trim() || process.env.SYN_GLOBAL_RULES_HOME_DIR?.trim() || "";
  const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
  if (!explicitHome && isTestEnv) return null;
  const homeDir = explicitHome || os.homedir();
  if (!homeDir) return null;
  try {
    const targets = discoverGlobalRuleTargets(homeDir, {
      ...(opts?.agyHomesDir ? { agyHomesDir: opts.agyHomesDir } : {}),
    });
    const res = distributeGlobalRules({
      dataDir,
      targets,
      dryRun: Boolean(opts?.dryRun),
      enforceRuleFileNames: true,
    });
    if (res.errors.length > 0) {
      console.warn("[globalRulesDistribute] auto-distribute reported errors:", res.errors);
    }
    return res;
  } catch (err) {
    console.warn("[globalRulesDistribute] auto-distribute failed (non-fatal):", err);
    return null;
  }
}

export function auditRetiredGlobalRules(markdown: string): RetiredRuleAuditReport {
  const lines = markdown.length === 0 ? [] : markdown.split(/\r?\n/);
  const findings: RetiredRuleFinding[] = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    for (const rule of RETIRED_GLOBAL_RULE_PATTERNS) {
      if (rule.pattern.test(line)) {
        findings.push({ lineNumber: idx + 1, patternId: rule.id, classification: "retired_rule_text", action: rule.action, line, reason: rule.reason });
        break;
      }
    }
  }
  const autoStripLines = findings.filter((f) => f.action === "auto_strip").length;
  const manualReviewLines = findings.filter((f) => f.action === "manual_review").length;
  return {
    totalLines: lines.length,
    matchedLines: findings.length,
    autoStripLines,
    manualReviewLines,
    hasRetiredRules: findings.length > 0,
    findings,
    activeCodeRetentionCount: PORACODE_ACTIVE_CODE_RETENTION_LIST.length,
  };
}

export function stripRetiredGlobalRuleBlocks(markdown: string): {
  cleaned: string;
  removedLines: number;
  findings: RetiredRuleFinding[];
  manualReviewFindings: RetiredRuleFinding[];
} {
  const report = auditRetiredGlobalRules(markdown);
  const autoStripFindings = report.findings.filter((f) => f.action === "auto_strip");
  const manualReviewFindings = report.findings.filter((f) => f.action === "manual_review");
  if (autoStripFindings.length === 0) {
    return { cleaned: markdown, removedLines: 0, findings: [], manualReviewFindings };
  }

  const matched = new Set(autoStripFindings.map((f) => f.lineNumber));
  const kept: string[] = [];
  let removedJustBefore = false;
  let prevWasBlankAfterRemoval = false;

  for (const [idx, line] of markdown.split(/\r?\n/).entries()) {
    if (matched.has(idx + 1)) {
      removedJustBefore = true;
      continue;
    }
    const isBlank = line.trim().length === 0;
    if (isBlank && removedJustBefore && (kept.length === 0 || kept[kept.length - 1]!.trim().length === 0)) {
      prevWasBlankAfterRemoval = true;
      continue;
    }
    if (!isBlank) {
      removedJustBefore = false;
      prevWasBlankAfterRemoval = false;
    } else if (prevWasBlankAfterRemoval) {
      continue;
    }
    kept.push(line);
  }

  while (kept.length > 0 && kept[kept.length - 1]!.trim().length === 0) kept.pop();
  const trailingNewline = markdown.endsWith("\n") && kept.length > 0 ? "\n" : "";
  return { cleaned: `${kept.join("\n")}${trailingNewline}`, removedLines: autoStripFindings.length, findings: autoStripFindings, manualReviewFindings };
}
