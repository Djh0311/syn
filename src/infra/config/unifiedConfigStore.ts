import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  EntriesAndConnectionsDomainSchema,
  PRIMARY_WRITER_OFFLINE_MESSAGE,
  PermissionsDomainSchema,
  RolesAndPreferencesDomainSchema,
  RuntimeAndAutomationDomainSchema, SharedFactRecordSchema,
  UNIFIED_CONFIG_DOMAIN_NAMES,
  UNIFIED_CONFIG_LOCAL_SETTINGS_KEYS,
  UNIFIED_CONFIG_SCHEMA_VERSION,
  UNIFIED_CONFIG_SHARED_SETTINGS_KEYS,
  UnifiedConfigCommitInputSchema,
  UnifiedConfigCurrentSchema,
  UnifiedConfigDomainsSchema,
  UnifiedConfigLocalPatchSchema,
  UnifiedConfigLocalSchema,
  UnifiedConfigRevisionMetaSchema,
  UnifiedConfigRollbackInputSchema,
  createDefaultUnifiedConfigDomains,
  findPlaintextSecretViolation,
  validateCredentialBindings,
  type CredentialRef,
  type UnifiedConfigCallerRole,
  type UnifiedConfigCommitInput,
  type UnifiedConfigCommittedView,
  type UnifiedConfigCurrent,
  type UnifiedConfigDomainName,
  type UnifiedConfigDomains,
  type UnifiedConfigErrorCode,
  type UnifiedConfigLocal,
  type UnifiedConfigLocalPatch,
  type UnifiedConfigRevisionMeta,
  type UnifiedConfigRollbackInput,
} from "../../shared/contracts/unifiedConfig";
import type { SafeSettings, SafeSettingsPatch } from "../../shared/protocol/core";
import { withBoundedFileLock } from "../gateway/moduleStorage";

export class UnifiedConfigError extends Error {
  readonly code: UnifiedConfigErrorCode;
  readonly statusCode: number;
  readonly status: number;
  readonly isolateFault = true;
  readonly details?: Record<string, unknown>;

  constructor(
    code: UnifiedConfigErrorCode,
    message: string,
    statusCode: number,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "UnifiedConfigError";
    this.code = code;
    this.statusCode = statusCode;
    this.status = statusCode;
    if (details) this.details = details;
  }
}

// Preserve optional explicit project bindings through revision writes and peer snapshots.
const runtimeSchema = RuntimeAndAutomationDomainSchema.extend({
  sharedFacts: z.array(SharedFactRecordSchema.extend({
    projectIds: z.array(z.string().trim().min(1).max(128)).max(512).optional(),
  })).max(128).default([]),
});
export const storedDomainsSchema = UnifiedConfigDomainsSchema.extend({ "runtime-and-automation": runtimeSchema });
const storedCommitSchema = UnifiedConfigCommitInputSchema.extend({ domains: storedDomainsSchema.partial().optional() });

const DOMAIN_SCHEMAS: { [K in UnifiedConfigDomainName]: z.ZodType<UnifiedConfigDomains[K]> } = {
  "entries-and-connections": EntriesAndConnectionsDomainSchema,
  "roles-and-preferences": RolesAndPreferencesDomainSchema,
  permissions: PermissionsDomainSchema,
  "runtime-and-automation": runtimeSchema,
};

export const configRootDir = (dataDir: string) => path.join(path.resolve(dataDir), "modules", "config");
const currentJsonPath = (dataDir: string) => path.join(configRootDir(dataDir), "CURRENT.json");
const globalRulesPath = (dataDir: string) => path.join(configRootDir(dataDir), "global-rules.md");
const revisionsDir = (dataDir: string) => path.join(configRootDir(dataDir), "revisions");
const revisionDir = (dataDir: string, rev: number) => path.join(revisionsDir(dataDir), String(rev));
const sharedLockPath = (dataDir: string) => path.join(path.resolve(dataDir), "runtime", "unified-config.lock");
const localLockPath = (dataDir: string, safeId: string) =>
  path.join(path.resolve(dataDir), "runtime", `unified-config-local-${safeId}.lock`);

function toSafeMachineId(machineId: string): string {
  if (typeof machineId !== "string") {
    throw new UnifiedConfigError("INVALID_CONFIG_INPUT", "machineId 必须为非空字符串", 400);
  }
  const trimmed = machineId.trim();
  if (!trimmed || trimmed.length > 128 || trimmed.includes("..") || /[/\\\0]/.test(trimmed)) {
    throw new UnifiedConfigError("INVALID_CONFIG_INPUT", `非法 machineId: ${machineId}`, 400);
  }
  const safe = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!safe || safe === "." || safe === "..") {
    throw new UnifiedConfigError("INVALID_CONFIG_INPUT", `非法 machineId: ${machineId}`, 400);
  }
  return safe;
}

function assertNotSymlink(filePath: string): void {
  if (fs.lstatSync(filePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new UnifiedConfigError("INVALID_CONFIG_INPUT", `拒绝符号链接配置路径: ${filePath}`, 400);
  }
}

function readTextIfExists(filePath: string): string | null {
  assertNotSymlink(filePath);
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function readJsonIfExists<T>(filePath: string, schema: z.ZodType<T>): T | null {
  const raw = readTextIfExists(filePath);
  return raw === null ? null : schema.parse(JSON.parse(raw));
}

function writePrivateAtomicSync(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNotSymlink(dir);
  assertNotSymlink(filePath);
  const tmp = `${filePath}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function readDomainsFromRevisionDirStrict(revDir: string): UnifiedConfigDomains {
  const result = {} as Record<UnifiedConfigDomainName, unknown>;
  for (const domainName of UNIFIED_CONFIG_DOMAIN_NAMES) {
    const filePath = path.join(revDir, `${domainName}.json`);
    const raw = readTextIfExists(filePath);
    if (raw === null) {
      throw new UnifiedConfigError(
        "INVALID_CONFIG_INPUT",
        `配置版本目录不完整，缺少域文件：${domainName}.json`,
        500,
        { domainName, filePath },
      );
    }
    try {
      result[domainName] = DOMAIN_SCHEMAS[domainName].parse(JSON.parse(raw));
    } catch (err) {
      throw new UnifiedConfigError(
        "INVALID_CONFIG_INPUT",
        `配置域文件损坏或格式无效 (${domainName}.json)：${err instanceof Error ? err.message : String(err)}`,
        500,
        { domainName, filePath },
      );
    }
  }
  return result as UnifiedConfigDomains;
}

function assertWriteRoleAllowed(committed: UnifiedConfigCommittedView, callerRole?: UnifiedConfigCallerRole): void {
  if (callerRole === undefined) return;
  const allowedRoles = committed.domains.permissions.globalConfigWriteRoles ?? ["main"];
  if (!allowedRoles.includes(callerRole)) {
    throw new UnifiedConfigError(
      "CONFIG_WRITE_ROLE_FORBIDDEN",
      `角色 "${callerRole}" 无权修改全局统一配置，仅允许：${allowedRoles.join(", ")}`,
      403,
      { callerRole, allowedRoles },
    );
  }
}

function assertLocalMachineIsPrimaryWriter(
  machineId: string,
  primaryWriterMachineId: string,
  primaryWriterOnline?: boolean,
): void {
  if (machineId !== primaryWriterMachineId) {
    if (primaryWriterOnline !== true) {
      throw new UnifiedConfigError("PRIMARY_WRITER_OFFLINE", PRIMARY_WRITER_OFFLINE_MESSAGE, 503, {
        machineId,
        primaryWriterMachineId,
      });
    }
    throw new UnifiedConfigError(
      "PRIMARY_WRITER_REQUIRED",
      "仅主写机可执行共享配置提交，请通过主写机转发",
      409,
      { machineId, primaryWriterMachineId },
    );
  }
}

function assertCredentialRefsValid(
  domains: UnifiedConfigDomains,
  localBindings?: Record<string, CredentialRef>,
): void {
  const errMsg = validateCredentialBindings(domains, localBindings);
  if (errMsg) {
    throw new UnifiedConfigError("CREDENTIAL_REF_INVALID", errMsg, 400);
  }
}

function mapZodError(error: z.ZodError, context: "commit" | "rollback" | "local"): UnifiedConfigError {
  const first = error.issues[0];
  const detail = first ? `${first.path.length ? `${first.path.join(".")}: ` : ""}${first.message}` : "配置参数校验失败";
  if (context === "local" && error.issues.some((issue) => issue.code === "unrecognized_keys")) {
    return new UnifiedConfigError("LOCAL_CONFIG_CONTAINS_SHARED_FIELD", `本机 local 配置禁止写入共享域字段：${detail}`, 400);
  }
  const isCredRef = error.issues.some((issue) =>
    issue.path.some((s) => s === "credentialRefs" || s === "credentialBindings" || s === "allowedOrigins" || s === "credentialRefId"),
  );
  return isCredRef
    ? new UnifiedConfigError("CREDENTIAL_REF_INVALID", `凭据引用配置无效：${detail}`, 400)
    : new UnifiedConfigError("INVALID_CONFIG_INPUT", `配置输入无效：${detail}`, 400);
}

function writeRevisionAndSwitchCurrent(
  dataDir: string,
  params: {
    nextRev: number;
    domains: UnifiedConfigDomains;
    meta: UnifiedConfigRevisionMeta;
    current: UnifiedConfigCurrent;
    globalRulesMd?: string;
  },
): void {
  const targetRevDir = revisionDir(dataDir, params.nextRev);
  // 1. Write complete revision directory first (all 4 domains + meta.json + global-rules.md when available)
  for (const domainName of UNIFIED_CONFIG_DOMAIN_NAMES) {
    writePrivateAtomicSync(
      path.join(targetRevDir, `${domainName}.json`),
      JSON.stringify(params.domains[domainName], null, 2) + "\n",
    );
  }
  writePrivateAtomicSync(path.join(targetRevDir, "meta.json"), JSON.stringify(params.meta, null, 2) + "\n");
  if (params.globalRulesMd !== undefined) {
    writePrivateAtomicSync(path.join(targetRevDir, "global-rules.md"), params.globalRulesMd);
  }

  // 2. Atomically switch CURRENT.json pointer second (revisions/<currentRev>/global-rules.md is the sole canonical source)
  writePrivateAtomicSync(currentJsonPath(dataDir), JSON.stringify(params.current, null, 2) + "\n");
}

function statStamp(filePath: string): string {
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    return st?.isFile() ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
  } catch {
    return "missing";
  }
}

/** Read-only check: returns true iff `<dataDir>/modules/config/CURRENT.json` exists. Never creates files or locks. */
export function isUnifiedConfigInitialized(dataDir: string): boolean {
  if (typeof dataDir !== "string" || !dataDir.trim()) return false;
  return Boolean(fs.lstatSync(currentJsonPath(dataDir), { throwIfNoEntry: false })?.isFile());
}

/** Read-only check: returns true iff `<dataDir>/modules/config/local/<machineId>.json` exists. Never creates files or locks. */
export function hasUnifiedConfigLocal(dataDir: string, machineId?: string): boolean {
  if (!machineId || !machineId.trim()) return false;
  try {
    const safeId = toSafeMachineId(machineId);
    return Boolean(
      fs.lstatSync(path.join(configRootDir(dataDir), "local", `${safeId}.json`), { throwIfNoEntry: false })?.isFile(),
    );
  } catch {
    return false;
  }
}

/**
 * Lightweight read-only cache validation stamp (`ino:size:mtimeMs`) for `CURRENT.json`
 * and optional `local/<machineId>.json`. Zero writes, zero locks.
 */
export function getUnifiedConfigCacheStamp(dataDir: string, machineId?: string): string {
  const currentStamp = statStamp(currentJsonPath(dataDir));
  if (!machineId || !machineId.trim()) return currentStamp;
  let safeId: string;
  try {
    safeId = toSafeMachineId(machineId);
  } catch {
    return `${currentStamp}|invalid`;
  }
  const localStamp = statStamp(path.join(configRootDir(dataDir), "local", `${safeId}.json`));
  return `${currentStamp}|${localStamp}`;
}

/** Read on each use. Reject links at every component below the trusted data directory. */
export function readUnifiedPromptFile(dataDir: string, name: string): string | undefined {
  if (!/^[a-zA-Z0-9_-]{1,96}(?:\.md)?$/.test(name)) return undefined;
  const root = configRootDir(dataDir);
  const dir = path.join(root, "prompts");
  const file = path.join(dir, name.endsWith(".md") ? name : name + ".md");
  try {
    for (const item of [path.resolve(dataDir), path.dirname(root), root, dir]) assertNotSymlink(item);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st?.isFile() || st.nlink !== 1 || st.size > 512_000) return undefined;
    const rawBytes = fs.readFileSync(file);
    if (rawBytes.includes(0)) throw Error("提示词文件包含非法空字节");
    return new TextDecoder("utf-8", { fatal: true }).decode(rawBytes).trim() || undefined;
  } catch {
    console.warn("[unifiedConfigStore] 提示词文件不可安全读取，采用默认提示词", name);
    return undefined;
  }
}

function revisionNumbers(dataDir: string) {
  const root = revisionsDir(dataDir);
  assertNotSymlink(root);
  return fs.existsSync(root) ? fs.readdirSync(root).filter(v => /^[1-9]\d*$/.test(v))
    .map(Number).filter(Number.isSafeInteger).sort((a,b) => b - a) : [];
}

function readCurrentPointer(dataDir: string): UnifiedConfigCurrent | null {
  try {
    return readJsonIfExists(currentJsonPath(dataDir), UnifiedConfigCurrentSchema);
  } catch (err) {
    if (!(err instanceof SyntaxError || err instanceof z.ZodError)) throw err;
    console.warn("[unifiedConfigStore] CURRENT.json 损坏，尝试恢复最近完整版本");
    return recoverRevision(dataDir, Infinity).current;
  }
}

function nextRevision(dataDir: string, base: number) {
  const head = readCurrentPointer(dataDir);
  return Math.max(base, head?.currentRev ?? 0) + 1;
}

/**
 * Read-only view of committed unified config. Never creates files, directories, or locks.
 * Once `CURRENT.json` exists, `revisions/<currentRev>/global-rules.md` is the sole canonical
 * rules source; top-level `modules/config/global-rules.md` is only read when uninitialized.
 */
export function readCommittedUnifiedConfig(dataDir: string): UnifiedConfigCommittedView {
  const root = configRootDir(dataDir);
  for (const dir of [path.dirname(root), root, revisionsDir(dataDir)]) assertNotSymlink(dir);
  const current = readCurrentPointer(dataDir);
  if (!current) {
    const legacyTopGlobalRules = readTextIfExists(globalRulesPath(dataDir));
    return {
      initialized: false,
      current: null,
      domains: createDefaultUnifiedConfigDomains(),
      globalRulesMd: legacyTopGlobalRules ?? "",
    };
  }
  const revDir = revisionDir(dataDir, current.currentRev);
  let domains: UnifiedConfigDomains;
  try {
    assertNotSymlink(revDir);
    const meta = readJsonIfExists(path.join(revDir, "meta.json"), UnifiedConfigRevisionMetaSchema);
    if (meta?.rev !== current.currentRev) throw Error("版本元数据不一致");
    domains = readDomainsFromRevisionDirStrict(revDir);
  } catch {
    console.warn("[unifiedConfigStore] 当前配置版本损坏，尝试回退", current.currentRev);
    return recoverRevision(dataDir, current.currentRev);
  }
  const revGlobalRulesPath = path.join(revDir, "global-rules.md");
  let revGlobalRules: string | null = null;
  let globalRulesUnavailable = false;
  try {
    revGlobalRules = readTextIfExists(revGlobalRulesPath);
  } catch (err) {
    console.warn("[unifiedConfigStore] 已提交版本缺少 global-rules.md，已降级为空规则继续运行:", {
      filePath: revGlobalRulesPath,
      currentRev: current.currentRev,
      err,
    });
    globalRulesUnavailable = true;
    revGlobalRules = "";
  }
  if (revGlobalRules === null) {
    console.warn("[unifiedConfigStore] 已提交版本缺少 global-rules.md，已降级为空规则继续运行:", {
      filePath: revGlobalRulesPath,
      currentRev: current.currentRev,
    });
    globalRulesUnavailable = true;
    revGlobalRules = "";
  }
  return {
    initialized: true,
    current,
    domains,
    globalRulesMd: revGlobalRules,
    ...(globalRulesUnavailable ? { globalRulesUnavailable: true } : {}),
  };
}

function recoverRevision(dataDir: string, before: number): UnifiedConfigCommittedView {
  for (const rev of revisionNumbers(dataDir)) {
    if (rev >= before) continue;
    const dir = revisionDir(dataDir, rev);
    try {
      assertNotSymlink(dir);
      const meta = readJsonIfExists(path.join(dir, "meta.json"), UnifiedConfigRevisionMetaSchema);
      if (meta?.rev !== rev) continue;
      const domains = readDomainsFromRevisionDirStrict(dir);
      const globalRulesMd = readTextIfExists(path.join(dir, "global-rules.md"));
      if (globalRulesMd === null) continue;
      const current = UnifiedConfigCurrentSchema.parse({ ...meta, currentRev: rev });
      console.warn("[unifiedConfigStore] 已回退到完整配置版本", rev);
      return { initialized: true, current, domains, globalRulesMd };
    } catch {
      console.warn("[unifiedConfigStore] 跳过损坏的历史版本", rev);
    }
  }
  throw new UnifiedConfigError("INVALID_CONFIG_INPUT", "配置损坏且无可恢复的合法版本", 500);
}

/** Read-only machine-local config (`local/<machineId>.json`). Never creates files or locks. */
export function readUnifiedConfigLocal(dataDir: string, machineId: string): UnifiedConfigLocal | null {
  let safeId: string;
  try {
    safeId = toSafeMachineId(machineId);
  } catch (err) {
    if (err instanceof UnifiedConfigError) return null;
    throw err;
  }
  return readJsonIfExists(path.join(configRootDir(dataDir), "local", `${safeId}.json`), UnifiedConfigLocalSchema);
}

/** Read-only revision metadata list sorted newest revision first. Never creates files or locks. */
export function listUnifiedConfigRevisions(dataDir: string): UnifiedConfigRevisionMeta[] {
  const current = readCurrentPointer(dataDir);
  if (!current || current.currentRev <= 0) return [];
  const revRoot = revisionsDir(dataDir);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(revRoot, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const metas: UnifiedConfigRevisionMeta[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const dirRev = Number(entry.name);
    if (!Number.isInteger(dirRev) || dirRev <= 0 || dirRev > current.currentRev) continue;
    const metaPath = path.join(revRoot, entry.name, "meta.json");
    const raw = readTextIfExists(metaPath);
    if (raw === null) continue;
    try {
      const parsed = UnifiedConfigRevisionMetaSchema.safeParse(JSON.parse(raw));
      if (parsed.success && parsed.data.rev === dirRev && parsed.data.rev <= current.currentRev) {
        metas.push(parsed.data);
      }
    } catch (err) {
      console.warn(`[unifiedConfigStore] 忽略损坏的 revision 元数据 (${metaPath}):`, err);
    }
  }
  return metas.sort((a, b) => b.rev - a.rev);
}

/** Read-only snapshot loader for a specific revision. Never creates files or locks. */
export function readUnifiedConfigRevision(
  dataDir: string,
  rev: number,
): { meta: UnifiedConfigRevisionMeta; domains: UnifiedConfigDomains; globalRulesMd: string } | null {
  if (!Number.isInteger(rev) || rev <= 0) return null;
  const current = readCurrentPointer(dataDir);
  if (!current || rev > current.currentRev) return null;
  const targetDir = revisionDir(dataDir, rev);
  let meta: UnifiedConfigRevisionMeta | null;
  let domains: UnifiedConfigDomains;
  try {
    assertNotSymlink(targetDir);
    meta = readJsonIfExists(path.join(targetDir, "meta.json"), UnifiedConfigRevisionMetaSchema);
    if (!meta || meta.rev !== rev) return null;
    domains = readDomainsFromRevisionDirStrict(targetDir);
  } catch {
    return null;
  }
  let globalRulesMd: string | null;
  try {
    globalRulesMd = readTextIfExists(path.join(targetDir, "global-rules.md"));
  } catch {
    return null;
  }
  if (globalRulesMd === null) return null;
  return {
    meta,
    domains,
    globalRulesMd,
  };
}

/**
 * Secondary-machine read-cache mirror: atomically mirrors a revision committed by the primary writer
 * into `<dataDir>/modules/config/{revisions/<rev>/, CURRENT.json}`.
 */
export function mirrorCommittedRevisionFromPrimary(
  dataDir: string,
  payload: {
    current: UnifiedConfigCurrent;
    meta: UnifiedConfigRevisionMeta;
    domains: UnifiedConfigDomains;
    globalRulesMd: string;
    globalRulesUnavailable?: boolean;
  },
): void {
  const current = UnifiedConfigCurrentSchema.parse(payload.current);
  const meta = UnifiedConfigRevisionMetaSchema.parse(payload.meta);
  const domains = storedDomainsSchema.parse(payload.domains);
  const globalRulesUnavailable = payload.globalRulesUnavailable === true;
  const globalRulesMd = globalRulesUnavailable
    ? undefined
    : typeof payload.globalRulesMd === "string"
      ? payload.globalRulesMd
      : "";
  if (meta.rev !== current.currentRev) {
    throw new UnifiedConfigError(
      "INVALID_CONFIG_INPUT",
      `主写机返回的版本不一致：currentRev=${current.currentRev}, meta.rev=${meta.rev}`,
      502,
    );
  }
  const secretHit = findPlaintextSecretViolation({ domains, globalRulesMd: globalRulesMd ?? "" }, "mirror");
  if (secretHit) {
    throw new UnifiedConfigError("PLAINTEXT_SECRET_FORBIDDEN", `拒绝镜像含明文密钥的配置（字段：${secretHit}）`, 400);
  }
  assertCredentialRefsValid(domains);
  withBoundedFileLock(sharedLockPath(dataDir), () => {
    const existingCurrent = readCurrentPointer(dataDir);
    if (existingCurrent && existingCurrent.currentRev > current.currentRev) {
      return;
    }
    writeRevisionAndSwitchCurrent(dataDir, {
      nextRev: current.currentRev,
      domains,
      meta,
      current,
      ...(globalRulesMd !== undefined ? { globalRulesMd } : {}),
    });
  });
}

/** Kernel-only atomic commit of shared unified config domains and/or `global-rules.md`. */
export function commitUnifiedConfig(
  dataDir: string,
  opts: {
    machineId: string;
    primaryWriterMachineId: string;
    primaryWriterOnline?: boolean;
    callerRole?: UnifiedConfigCallerRole;
    input: UnifiedConfigCommitInput;
  },
): {
  current: UnifiedConfigCurrent;
  meta: UnifiedConfigRevisionMeta;
  domains: UnifiedConfigDomains;
  globalRulesMd: string;
} {
  const machineId = opts.machineId.trim();
  const primaryWriterId = opts.primaryWriterMachineId.trim();
  if (!machineId || !primaryWriterId) {
    throw new UnifiedConfigError("INVALID_CONFIG_INPUT", "machineId 与 primaryWriterMachineId 均不能为空", 400);
  }
  const rawSecretHit = findPlaintextSecretViolation(opts.input, "input");
  if (rawSecretHit) {
    throw new UnifiedConfigError(
      "PLAINTEXT_SECRET_FORBIDDEN",
      `禁止在统一配置中写入明文密钥（字段：${rawSecretHit}），请改用 CredentialRef 绑定 secretBox`,
      400,
      { path: rawSecretHit },
    );
  }
  const parsedInput = storedCommitSchema.safeParse(opts.input);
  if (!parsedInput.success) throw mapZodError(parsedInput.error, "commit");

  return withBoundedFileLock(sharedLockPath(dataDir), () => {
    const committed = readCommittedUnifiedConfig(dataDir);
    const currentRev = committed.current?.currentRev ?? 0;
    const effectivePrimaryWriterId = committed.current?.primaryWriterMachineId ?? primaryWriterId;

    assertWriteRoleAllowed(committed, opts.callerRole);
    assertLocalMachineIsPrimaryWriter(machineId, effectivePrimaryWriterId, opts.primaryWriterOnline);

    if (parsedInput.data.baseRev !== currentRev) {
      throw new UnifiedConfigError(
        "REVISION_CONFLICT",
        `配置版本冲突：当前版本为 rev=${currentRev}，但请求 baseRev=${parsedInput.data.baseRev}`,
        409,
        { currentRev, baseRev: parsedInput.data.baseRev },
      );
    }

    const changedDomains: UnifiedConfigDomainName[] = [];
    const nextDomains: UnifiedConfigDomains = { ...committed.domains };
    const inc = parsedInput.data.domains;
    if (inc) {
      if (inc["entries-and-connections"] !== undefined) {
        nextDomains["entries-and-connections"] = inc["entries-and-connections"];
        changedDomains.push("entries-and-connections");
      }
      if (inc["roles-and-preferences"] !== undefined) {
        nextDomains["roles-and-preferences"] = inc["roles-and-preferences"];
        changedDomains.push("roles-and-preferences");
      }
      if (inc.permissions !== undefined) {
        nextDomains.permissions = inc.permissions;
        changedDomains.push("permissions");
      }
      if (inc["runtime-and-automation"] !== undefined) {
        nextDomains["runtime-and-automation"] = inc["runtime-and-automation"];
        changedDomains.push("runtime-and-automation");
      }
    }

    const validatedDomains = storedDomainsSchema.parse(nextDomains);
    const mergedSecretHit = findPlaintextSecretViolation(validatedDomains, "domains");
    if (mergedSecretHit) {
      throw new UnifiedConfigError("PLAINTEXT_SECRET_FORBIDDEN", `禁止在统一配置中写入明文密钥（字段：${mergedSecretHit}）`, 400, {
        path: mergedSecretHit,
      });
    }
    assertCredentialRefsValid(validatedDomains);

    const nextRev = nextRevision(dataDir, currentRev);
    const updatedAt = new Date().toISOString();
    const globalRulesUpdated = parsedInput.data.globalRulesMd !== undefined;
    const omitGlobalRules = !globalRulesUpdated && committed.globalRulesUnavailable === true;
    const nextGlobalRulesMd = globalRulesUpdated ? parsedInput.data.globalRulesMd! : committed.globalRulesMd;
    const resolvedPrimaryWriter = validatedDomains["roles-and-preferences"].primaryWriterMachineId ?? effectivePrimaryWriterId;
    const summaryField = parsedInput.data.summary ? { summary: parsedInput.data.summary } : {};

    const meta = UnifiedConfigRevisionMetaSchema.parse({
      schemaVersion: UNIFIED_CONFIG_SCHEMA_VERSION,
      rev: nextRev,
      parentRev: currentRev,
      updatedAt,
      updatedByMachineId: machineId,
      primaryWriterMachineId: resolvedPrimaryWriter,
      ...summaryField,
      changedDomains,
      globalRulesUpdated,
    });
    const current = UnifiedConfigCurrentSchema.parse({
      schemaVersion: UNIFIED_CONFIG_SCHEMA_VERSION,
      currentRev: nextRev,
      updatedAt,
      updatedByMachineId: machineId,
      primaryWriterMachineId: resolvedPrimaryWriter,
      ...summaryField,
    });

    writeRevisionAndSwitchCurrent(dataDir, {
      nextRev,
      domains: validatedDomains,
      meta,
      current,
      ...(omitGlobalRules ? {} : { globalRulesMd: nextGlobalRulesMd }),
    });
    return { current, meta, domains: validatedDomains, globalRulesMd: nextGlobalRulesMd };
  });
}

/** Kernel-only rollback to a historical revision by creating a brand new monotonic `currentRev + 1`. */
export function rollbackUnifiedConfig(
  dataDir: string,
  opts: {
    machineId: string;
    primaryWriterMachineId: string;
    primaryWriterOnline?: boolean;
    callerRole?: UnifiedConfigCallerRole;
    input: UnifiedConfigRollbackInput;
  },
): {
  current: UnifiedConfigCurrent;
  meta: UnifiedConfigRevisionMeta;
  domains: UnifiedConfigDomains;
  globalRulesMd: string;
} {
  const machineId = opts.machineId.trim();
  const primaryWriterId = opts.primaryWriterMachineId.trim();
  if (!machineId || !primaryWriterId) {
    throw new UnifiedConfigError("INVALID_CONFIG_INPUT", "machineId 与 primaryWriterMachineId 均不能为空", 400);
  }
  const rawSecretHit = findPlaintextSecretViolation(opts.input, "input");
  if (rawSecretHit) {
    throw new UnifiedConfigError(
      "PLAINTEXT_SECRET_FORBIDDEN",
      `禁止在统一配置中写入明文密钥（字段：${rawSecretHit}），请改用 CredentialRef 绑定 secretBox`,
      400,
      { path: rawSecretHit },
    );
  }
  const parsedInput = UnifiedConfigRollbackInputSchema.safeParse(opts.input);
  if (!parsedInput.success) throw mapZodError(parsedInput.error, "rollback");

  return withBoundedFileLock(sharedLockPath(dataDir), () => {
    const committed = readCommittedUnifiedConfig(dataDir);
    const currentRev = committed.current?.currentRev ?? 0;
    const effectivePrimaryWriterId = committed.current?.primaryWriterMachineId ?? primaryWriterId;

    assertWriteRoleAllowed(committed, opts.callerRole);
    assertLocalMachineIsPrimaryWriter(machineId, effectivePrimaryWriterId, opts.primaryWriterOnline);

    if (parsedInput.data.baseRev !== currentRev) {
      throw new UnifiedConfigError(
        "REVISION_CONFLICT",
        `回滚版本冲突：当前版本为 rev=${currentRev}，但请求 baseRev=${parsedInput.data.baseRev}`,
        409,
        { currentRev, baseRev: parsedInput.data.baseRev },
      );
    }

    const target = readUnifiedConfigRevision(dataDir, parsedInput.data.targetRev);
    if (!target) {
      throw new UnifiedConfigError("ROLLBACK_TARGET_NOT_FOUND", `目标回滚版本 rev=${parsedInput.data.targetRev} 不存在`, 404, {
        targetRev: parsedInput.data.targetRev,
      });
    }
    const targetSecretHit = findPlaintextSecretViolation(target.domains, "domains");
    if (targetSecretHit) {
      throw new UnifiedConfigError("PLAINTEXT_SECRET_FORBIDDEN", `目标回滚版本包含明文密钥（字段：${targetSecretHit}）`, 400, {
        path: targetSecretHit,
      });
    }
    assertCredentialRefsValid(target.domains);

    const changedDomains = UNIFIED_CONFIG_DOMAIN_NAMES.filter(
      (name) => JSON.stringify(committed.domains[name]) !== JSON.stringify(target.domains[name]),
    );
    const globalRulesUpdated = target.globalRulesMd !== committed.globalRulesMd;
    const nextRev = nextRevision(dataDir, currentRev);
    const updatedAt = new Date().toISOString();
    const resolvedPrimaryWriter = target.domains["roles-and-preferences"].primaryWriterMachineId ?? effectivePrimaryWriterId;
    const summary = parsedInput.data.summary ?? `回滚至 rev=${parsedInput.data.targetRev}`;

    const meta = UnifiedConfigRevisionMetaSchema.parse({
      schemaVersion: UNIFIED_CONFIG_SCHEMA_VERSION,
      rev: nextRev,
      parentRev: currentRev,
      updatedAt,
      updatedByMachineId: machineId,
      primaryWriterMachineId: resolvedPrimaryWriter,
      summary,
      rollbackFromRev: parsedInput.data.targetRev,
      changedDomains,
      globalRulesUpdated,
    });
    const current = UnifiedConfigCurrentSchema.parse({
      schemaVersion: UNIFIED_CONFIG_SCHEMA_VERSION,
      currentRev: nextRev,
      updatedAt,
      updatedByMachineId: machineId,
      primaryWriterMachineId: resolvedPrimaryWriter,
      summary,
      rollbackFromRev: parsedInput.data.targetRev,
    });

    writeRevisionAndSwitchCurrent(dataDir, {
      nextRev,
      domains: target.domains,
      meta,
      current,
      globalRulesMd: target.globalRulesMd,
    });
    return { current, meta, domains: target.domains, globalRulesMd: target.globalRulesMd };
  });
}

function applyNullableRecordPatch<T>(base: Record<string, T>, patch?: Record<string, T | null>): Record<string, T> {
  if (!patch) return { ...base };
  const next: Record<string, T> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete next[k];
    else next[k] = v;
  }
  return next;
}

const LOCAL_SCALAR_SETTINGS_KEYS = [
  "kbDir",
  "kbWriteMode",
  "kbPublishRemote",
  "theme",
  "locale",
  "spotlightShortcut",
  "spotlightEnabled",
  "audioChimes",
  "preventSleepWhileWorking",
  "claudeOfficialStopped",
  "gatewayPrimaryUrl",
  "gatewayRole",
  "gatewayFallbackTimeoutMs",
] as const;

export type SharedSafeSettingsKey = (typeof UNIFIED_CONFIG_SHARED_SETTINGS_KEYS)[number];
export type LocalSafeSettingsKey = (typeof UNIFIED_CONFIG_LOCAL_SETTINGS_KEYS)[number];
export type SharedSafeSettingsPatch = Partial<Pick<SafeSettings, SharedSafeSettingsKey>>;

const SHARED_SETTINGS_KEY_SET = new Set<string>(UNIFIED_CONFIG_SHARED_SETTINGS_KEYS);
const LOCAL_SETTINGS_KEY_SET = new Set<string>(UNIFIED_CONFIG_LOCAL_SETTINGS_KEYS);

/**
 * Pure projection from unified config committed 4 domains + machine-local config
 * to legacy `SafeSettings` shape (single source of truth for `SettingsManager.read()`).
 */
export function projectSafeSettingsFromUnifiedConfig(
  committed: UnifiedConfigCommittedView,
  local: UnifiedConfigLocal | null,
): SafeSettings {
  const roles = committed.domains["roles-and-preferences"];
  const runtime = committed.domains["runtime-and-automation"];
  const out: SafeSettings = {};

  if (roles.defaultEntryId !== undefined) out.defaultAgent = roles.defaultEntryId;
  if (roles.defaultModelId !== undefined) out.defaultModel = roles.defaultModelId;
  if (roles.defaultScheduleEntryId !== undefined) out.defaultScheduleEntryId = roles.defaultScheduleEntryId;
  if (roles.defaultScheduleModelId !== undefined) out.defaultScheduleModelId = roles.defaultScheduleModelId;
  if (roles.defaultPermissionMode !== undefined) out.defaultPermissionMode = roles.defaultPermissionMode;
  if (roles.projectDefaultAgents !== undefined) out.projectDefaultAgents = { ...roles.projectDefaultAgents };
  if (roles.preferences.autoArchiveOnSuccess !== undefined) {
    out.autoArchiveOnSuccess = roles.preferences.autoArchiveOnSuccess;
  }
  if (runtime.claudeThrottle !== undefined) out.claudeThrottle = { ...runtime.claudeThrottle };
  if (runtime.lennyAutoResume !== undefined) out.lennyAutoResume = { ...runtime.lennyAutoResume };
  if (runtime.synHubCodeMode !== undefined) out.synHubCodeMode = { ...runtime.synHubCodeMode };

  if (local) {
    for (const key of LOCAL_SCALAR_SETTINGS_KEYS) {
      if (local[key] !== undefined) {
        (out as Record<string, unknown>)[key] = local[key];
      }
    }
    if (local.notifications !== undefined) {
      out.notifications = { ...local.notifications };
    }
  }

  return out;
}

/**
 * Pure helper applying a shared `SafeSettings` patch (and optional cleared keys for undo)
 * onto `UnifiedConfigDomains`, returning only the modified domain slice(s).
 */
export function applySharedSafeSettingsPatchToDomains(
  baseDomains: UnifiedConfigDomains,
  sharedPatch: SharedSafeSettingsPatch,
  opts?: {
    replaceObjects?: boolean;
    clearKeys?: readonly SharedSafeSettingsKey[];
  },
): Partial<UnifiedConfigDomains> {
  const replaceObjects = opts?.replaceObjects === true;
  const clearSet = new Set<SharedSafeSettingsKey>(opts?.clearKeys ?? []);
  const nextRoles = {
    ...baseDomains["roles-and-preferences"],
    preferences: { ...baseDomains["roles-and-preferences"].preferences },
  };
  const nextRuntime = {
    ...baseDomains["runtime-and-automation"],
  };
  let rolesChanged = false;
  let runtimeChanged = false;

  if (clearSet.has("defaultAgent")) {
    delete nextRoles.defaultEntryId;
    rolesChanged = true;
  } else if (sharedPatch.defaultAgent !== undefined) {
    nextRoles.defaultEntryId = sharedPatch.defaultAgent;
    rolesChanged = true;
  }

  if (clearSet.has("defaultModel")) {
    delete nextRoles.defaultModelId;
    rolesChanged = true;
  } else if (sharedPatch.defaultModel !== undefined) {
    nextRoles.defaultModelId = sharedPatch.defaultModel;
    rolesChanged = true;
  }

  if (clearSet.has("defaultScheduleEntryId")) {
    delete nextRoles.defaultScheduleEntryId;
    rolesChanged = true;
  } else if (sharedPatch.defaultScheduleEntryId !== undefined) {
    nextRoles.defaultScheduleEntryId = sharedPatch.defaultScheduleEntryId;
    rolesChanged = true;
  }

  if (clearSet.has("defaultScheduleModelId")) {
    delete nextRoles.defaultScheduleModelId;
    rolesChanged = true;
  } else if (sharedPatch.defaultScheduleModelId !== undefined) {
    nextRoles.defaultScheduleModelId = sharedPatch.defaultScheduleModelId;
    rolesChanged = true;
  }

  if (clearSet.has("defaultPermissionMode")) {
    delete nextRoles.defaultPermissionMode;
    rolesChanged = true;
  } else if (sharedPatch.defaultPermissionMode !== undefined) {
    nextRoles.defaultPermissionMode = sharedPatch.defaultPermissionMode;
    rolesChanged = true;
  }

  if (clearSet.has("projectDefaultAgents")) {
    delete nextRoles.projectDefaultAgents;
    rolesChanged = true;
  } else if (sharedPatch.projectDefaultAgents !== undefined) {
    const merged: Record<string, string> = replaceObjects
      ? {}
      : { ...(baseDomains["roles-and-preferences"].projectDefaultAgents ?? {}) };
    for (const [projId, agentId] of Object.entries(sharedPatch.projectDefaultAgents)) {
      const trimmed = agentId.trim();
      if (!trimmed) delete merged[projId];
      else merged[projId] = trimmed;
    }
    nextRoles.projectDefaultAgents = merged;
    rolesChanged = true;
  }

  if (clearSet.has("autoArchiveOnSuccess")) {
    delete nextRoles.preferences.autoArchiveOnSuccess;
    rolesChanged = true;
  } else if (sharedPatch.autoArchiveOnSuccess !== undefined) {
    nextRoles.preferences.autoArchiveOnSuccess = sharedPatch.autoArchiveOnSuccess;
    rolesChanged = true;
  }

  if (clearSet.has("claudeThrottle")) {
    delete nextRuntime.claudeThrottle;
    runtimeChanged = true;
  } else if (sharedPatch.claudeThrottle !== undefined) {
    nextRuntime.claudeThrottle = replaceObjects
      ? { ...sharedPatch.claudeThrottle }
      : { ...(baseDomains["runtime-and-automation"].claudeThrottle ?? {}), ...sharedPatch.claudeThrottle };
    runtimeChanged = true;
  }

  if (clearSet.has("lennyAutoResume")) {
    delete nextRuntime.lennyAutoResume;
    runtimeChanged = true;
  } else if (sharedPatch.lennyAutoResume !== undefined) {
    nextRuntime.lennyAutoResume = replaceObjects
      ? { ...sharedPatch.lennyAutoResume }
      : { ...(baseDomains["runtime-and-automation"].lennyAutoResume ?? {}), ...sharedPatch.lennyAutoResume };
    runtimeChanged = true;
  }

  if (clearSet.has("synHubCodeMode")) {
    delete nextRuntime.synHubCodeMode;
    runtimeChanged = true;
  } else if (sharedPatch.synHubCodeMode !== undefined) {
    nextRuntime.synHubCodeMode = replaceObjects
      ? { ...sharedPatch.synHubCodeMode }
      : { ...(baseDomains["runtime-and-automation"].synHubCodeMode ?? {}), ...sharedPatch.synHubCodeMode };
    runtimeChanged = true;
  }

  const out: Partial<UnifiedConfigDomains> = {};
  if (rolesChanged) out["roles-and-preferences"] = nextRoles;
  if (runtimeChanged) out["runtime-and-automation"] = nextRuntime;
  return out;
}

/**
 * Splits a validated `SafeSettingsPatch` strictly by SSOT ownership constants
 * (`UNIFIED_CONFIG_SHARED_SETTINGS_KEYS` vs `UNIFIED_CONFIG_LOCAL_SETTINGS_KEYS`).
 */
export function splitSafeSettingsPatch(patch: SafeSettingsPatch): {
  sharedPatch: SharedSafeSettingsPatch;
  localPatch: UnifiedConfigLocalPatch;
  hasShared: boolean;
  hasLocal: boolean;
  applySharedToDomains: (
    baseDomains: UnifiedConfigDomains,
    opts?: { replaceObjects?: boolean },
  ) => Partial<UnifiedConfigDomains>;
} {
  const sharedPatch: SharedSafeSettingsPatch = {};
  const localPatch: UnifiedConfigLocalPatch = {};
  let hasShared = false;
  let hasLocal = false;

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (SHARED_SETTINGS_KEY_SET.has(key)) {
      (sharedPatch as Record<string, unknown>)[key] = value;
      hasShared = true;
    } else if (LOCAL_SETTINGS_KEY_SET.has(key)) {
      (localPatch as Record<string, unknown>)[key] = value;
      hasLocal = true;
    }
  }

  return {
    sharedPatch,
    localPatch,
    hasShared,
    hasLocal,
    applySharedToDomains: (baseDomains, opts) =>
      applySharedSafeSettingsPatchToDomains(baseDomains, sharedPatch, opts),
  };
}

/** Kernel-only update of machine-local config (`local/<machineId>.json`). Works even when primary writer is offline. */
export function updateUnifiedConfigLocal(
  dataDir: string,
  machineId: string,
  patch: UnifiedConfigLocalPatch,
  opts?: { replaceNotifications?: boolean },
): UnifiedConfigLocal {
  const safeId = toSafeMachineId(machineId);
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new UnifiedConfigError("INVALID_CONFIG_INPUT", "local 配置补丁必须为 JSON 对象", 400);
  }
  const secretHit = findPlaintextSecretViolation(patch, "local");
  if (secretHit) {
    throw new UnifiedConfigError("PLAINTEXT_SECRET_FORBIDDEN", `禁止在 local 配置中写入明文密钥（字段：${secretHit}）`, 400, {
      path: secretHit,
    });
  }
  const parsedPatch = UnifiedConfigLocalPatchSchema.safeParse(patch);
  if (!parsedPatch.success) throw mapZodError(parsedPatch.error, "local");

  return withBoundedFileLock(localLockPath(dataDir, safeId), () => {
    const filePath = path.join(configRootDir(dataDir), "local", `${safeId}.json`);
    const existing = readJsonIfExists(filePath, UnifiedConfigLocalSchema);
    const nextRaw: Record<string, unknown> = {
      schemaVersion: UNIFIED_CONFIG_SCHEMA_VERSION,
      machineId: machineId.trim(),
      updatedAt: new Date().toISOString(),
      cliPaths: applyNullableRecordPatch(existing?.cliPaths ?? {}, parsedPatch.data.cliPaths),
      localEndpoints: applyNullableRecordPatch(existing?.localEndpoints ?? {}, parsedPatch.data.localEndpoints),
      projectPaths: applyNullableRecordPatch(existing?.projectPaths ?? {}, parsedPatch.data.projectPaths),
      credentialBindings: applyNullableRecordPatch(existing?.credentialBindings ?? {}, parsedPatch.data.credentialBindings),
      notes: applyNullableRecordPatch(existing?.notes ?? {}, parsedPatch.data.notes),
    };

    for (const key of LOCAL_SCALAR_SETTINGS_KEYS) {
      const incoming = parsedPatch.data[key];
      if (incoming === null) continue;
      const resolved = incoming !== undefined ? incoming : existing?.[key];
      if (resolved !== undefined) {
        nextRaw[key] = resolved;
      }
    }

    if (parsedPatch.data.notifications !== null) {
      if (parsedPatch.data.notifications !== undefined) {
        nextRaw.notifications = opts?.replaceNotifications
          ? { ...parsedPatch.data.notifications }
          : { ...(existing?.notifications ?? {}), ...parsedPatch.data.notifications };
      } else if (existing?.notifications !== undefined) {
        nextRaw.notifications = { ...existing.notifications };
      }
    }

    const next = UnifiedConfigLocalSchema.parse(nextRaw);

    const nextSecretHit = findPlaintextSecretViolation(next, "local");
    if (nextSecretHit) {
      throw new UnifiedConfigError("PLAINTEXT_SECRET_FORBIDDEN", `禁止在 local 配置中写入明文密钥（字段：${nextSecretHit}）`, 400, {
        path: nextSecretHit,
      });
    }
    const committedDomains = readCommittedUnifiedConfig(dataDir).domains;
    assertCredentialRefsValid(committedDomains, next.credentialBindings);
    writePrivateAtomicSync(filePath, JSON.stringify(next, null, 2) + "\n");
    return next;
  });
}
