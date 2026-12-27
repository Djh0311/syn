import { SafeSettingsPatch } from "../shared/protocol";
import {
  PRIMARY_WRITER_OFFLINE_MESSAGE,
  UNIFIED_CONFIG_LOCAL_SETTINGS_KEYS,
  UNIFIED_CONFIG_SHARED_SETTINGS_KEYS,
  type UnifiedConfigCallerRole,
  type UnifiedConfigDomains,
  type UnifiedConfigLocalPatch,
} from "../shared/contracts/unifiedConfig";
import {
  UnifiedConfigError,
  applySharedSafeSettingsPatchToDomains,
  commitUnifiedConfig,
  getUnifiedConfigCacheStamp,
  isUnifiedConfigInitialized,
  projectSafeSettingsFromUnifiedConfig,
  readCommittedUnifiedConfig,
  readUnifiedConfigLocal,
  splitSafeSettingsPatch,
  updateUnifiedConfigLocal,
  type SharedSafeSettingsKey,
  type SharedSafeSettingsPatch,
} from "../infra/config/unifiedConfigStore";
import { withModuleFileLock } from "./moduleHost";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { isSensitiveKey, redactSecrets, redactValue } from "../shared/redaction";
import { RedlineBlockedError } from "../infra/gateway/redlineGate";
import { createModuleStorage } from "../infra/gateway/moduleStorage";
import { defaultGovernanceDataDir } from "./gavelGate";

const throttleSettings = z
  .strictObject({
    minIntervalMs: z
      .int()
      .nonnegative()
      .transform((ms) => Math.max(15000, ms)),
    maxPerMinute: z
      .int()
      .positive()
      .transform((n) => Math.min(2, n)),
    maxPerHour: z
      .int()
      .positive()
      .transform((n) => Math.min(20, n)),
  })
  .partial();

export function clampClaudeThrottle(raw: unknown) {
  const parsed = throttleSettings.safeParse(raw);
  return { minIntervalMs: 15000, maxPerMinute: 2, maxPerHour: 20, ...(parsed.success ? parsed.data : {}) };
}
export const SafeSettingsSchema = SafeSettingsPatch;
const document = z.record(z.string(), z.json());
const MAX_SNAPSHOT_FILES = 50;
const UUID_JSON_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;

function pruneOldSnapshots(dir: string, keep = MAX_SNAPSHOT_FILES) {
  try {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && UUID_JSON_RE.test(e.name))
      .map((e) => {
        const full = path.join(dir, e.name);
        return { full, mtimeMs: fs.lstatSync(full, { throwIfNoEntry: false })?.mtimeMs ?? 0 };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(keep)) {
      fs.rmSync(stale.full, { force: true });
    }
  } catch (err) {
    console.warn("清理设置历史快照失败:", err);
  }
}
function view(data: unknown) {
  // Legacy settings can repeat a credential in an otherwise public field.
  const known = new Set<string>();
  function collect(value: unknown, protectedField = false) {
    if (protectedField && typeof value === "string" && value.length) known.add(value);
    if (value && typeof value === "object")
      for (const [key, item] of Object.entries(value)) collect(item, protectedField || isSensitiveKey(key));
  }
  collect(data);
  const values = [...known].sort((a, b) => b.length - a.length);
  function cleanString(text: string) {
    for (const secret of values) text = text.replaceAll(secret, "[REDACTED]");
    return redactSecrets(text);
  }
  function clean(value: unknown): unknown {
    if (typeof value === "string") return cleanString(value);
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => !isSensitiveKey(key))
          .map(([key, item]) => [cleanString(key), clean(item)]),
      );
    return value;
  }
  return document.parse(redactValue(clean(data)));
}
const hash = (raw: string | null) =>
  createHash("sha256")
    .update(raw ?? "")
    .digest("hex");
const keysHash = (data: Record<string, unknown>, keys: readonly string[]) => {
  const subset = Object.fromEntries(
    [...keys]
      .sort()
      .filter((k) => Object.hasOwn(data, k))
      .map((k) => [k, data[k]]),
  );
  return hash(JSON.stringify(subset));
};
const fault = (statusCode: number, message: string) => Object.assign(Error(message), { statusCode });
function checkPath(dir: string) {
  let resolved = path.resolve(dir);
  const check = (target: string) => {
    if (/(?:^|[/\\])\.(?:ssh|aws|gnupg)(?:[/\\]|$)/i.test(target))
      throw new RedlineBlockedError("credential");
  };
  check(resolved);
  const suffix: string[] = [];
  while (!fs.lstatSync(resolved, { throwIfNoEntry: false })) {
    suffix.unshift(path.basename(resolved));
    resolved = path.dirname(resolved);
  }
  check(path.join(fs.realpathSync(resolved), ...suffix));
}
function hasUnknownNestedKeys(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const obj = input as Record<string, unknown>;
  for (const key of ["notifications", "lennyAutoResume", "claudeThrottle", "synHubCodeMode"] as const) {
    const nested = obj[key];
    if (nested === undefined || !nested || typeof nested !== "object" || Array.isArray(nested)) continue;
    const sub = SafeSettingsPatch.shape[key];
    const unwrapped = "unwrap" in sub && typeof sub.unwrap === "function" ? sub.unwrap() : sub;
    const shape = (unwrapped as { shape?: Record<string, unknown> }).shape;
    if (shape && Object.keys(nested).some((k) => !Object.hasOwn(shape, k))) return true;
  }
  return false;
}
export interface SettingsUnifiedConfigPrimaryState {
  primaryWriterMachineId: string;
  primaryWriterOnline: boolean;
  primaryNode?: { baseUrl: string; token?: string; nodeId: string };
}

export interface SettingsMutationCallerOptions {
  callerRole?: UnifiedConfigCallerRole;
  headers?: Record<string, string | string[] | undefined>;
}

export interface SettingsUnifiedConfigOptions {
  machineId?: string;
  getPrimaryWriterState?: () => Promise<SettingsUnifiedConfigPrimaryState>;
  forwardSharedMutation?: (
    input: {
      baseRev: number;
      domains: Partial<UnifiedConfigDomains>;
      summary?: string;
    },
    primaryNode?: { baseUrl: string; token?: string; nodeId: string },
    callerOpts?: SettingsMutationCallerOptions,
  ) => Promise<void>;
}

const SHARED_KEY_SET = new Set<string>(UNIFIED_CONFIG_SHARED_SETTINGS_KEYS);
const LOCAL_KEY_SET = new Set<string>(UNIFIED_CONFIG_LOCAL_SETTINGS_KEYS);
const snapshotSchema = z.object({
  mode: z.literal("unified-config").optional(),
  previous: document,
  keys: z.array(z.union([SafeSettingsSchema.keyof(), z.literal("ops")])),
  missing: z.boolean(),
  afterHash: z.string(),
  afterKeysHash: z.string().optional(),
});

export class SettingsManager {
  private dataDir: string;
  private storage;
  private file;
  private readCache?: { stamp: string; value: Record<string, unknown> };
  private unifiedConfigOptions?: SettingsUnifiedConfigOptions;

  constructor(dataDir = defaultGovernanceDataDir(), unifiedConfigOptions?: SettingsUnifiedConfigOptions) {
    this.dataDir = path.resolve(dataDir);
    this.storage = createModuleStorage(dataDir, "settings");
    this.file = path.resolve(dataDir, "settings.json");
    this.unifiedConfigOptions = unifiedConfigOptions;
  }

  configureUnifiedConfig(options: SettingsUnifiedConfigOptions): void {
    this.unifiedConfigOptions = options;
  }

  private shouldUseUnifiedConfig(): boolean {
    return Boolean(this.unifiedConfigOptions) || isUnifiedConfigInitialized(this.dataDir);
  }

  private shouldUseUnifiedConfigForRestore(s: z.infer<typeof snapshotSchema>): boolean {
    return !s.keys.includes("ops") && (s.mode === "unified-config" || this.shouldUseUnifiedConfig());
  }

  private resolvePrimaryWriterId(
    committed: ReturnType<typeof readCommittedUnifiedConfig>,
    fallbackMachineId: string,
  ): string {
    return (
      committed.current?.primaryWriterMachineId ??
      committed.domains["roles-and-preferences"].primaryWriterMachineId ??
      fallbackMachineId
    );
  }

  private assertWriteRoleAllowed(callerRole: UnifiedConfigCallerRole): void {
    const committed = readCommittedUnifiedConfig(this.dataDir);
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

  private resolveMachineId(): string {
    const explicit = this.unifiedConfigOptions?.machineId?.trim();
    if (explicit) return explicit;
    const machineFile = path.join(this.dataDir, "machine.json");
    if (fs.existsSync(machineFile)) {
      try {
        const raw = fs.readFileSync(machineFile, "utf8");
        const parsed = JSON.parse(raw) as { machineId?: unknown };
        if (typeof parsed?.machineId === "string" && parsed.machineId.trim()) {
          return parsed.machineId.trim();
        }
      } catch (err) {
        console.warn("[SettingsManager] failed to read machine.json:", machineFile, err);
      }
    }
    const committed = readCommittedUnifiedConfig(this.dataDir);
    return committed.current?.primaryWriterMachineId ?? "local";
  }

  private validatePatch(input: unknown): SafeSettingsPatch {
    if (hasUnknownNestedKeys(input)) throw fault(400, "Invalid settings patch");
    const parsed = SafeSettingsSchema.safeParse(input);
    if (!parsed.success) throw fault(400, "Invalid settings patch");
    const patch = parsed.data;
    if (patch.claudeThrottle !== undefined) {
      patch.claudeThrottle = clampClaudeThrottle(patch.claudeThrottle);
    }
    if (JSON.stringify(patch) !== JSON.stringify(view(patch))) throw fault(400, "Sensitive settings value");
    if (patch.kbDir) checkPath(patch.kbDir);
    return patch;
  }

  private fileStamp(): string {
    try {
      const st = fs.lstatSync(this.file, { throwIfNoEntry: false });
      return st?.isFile() ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
    } catch {
      return "missing";
    }
  }
  private raw() {
    let fd: number;
    try {
      fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      return fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  }
  readClaudeThrottle() {
    try {
      return clampClaudeThrottle(this.read().claudeThrottle);
    } catch (error) {
      // Invalid legacy JSON must not prevent the queue from starting with its official limits.
      if (error instanceof SyntaxError || error instanceof z.ZodError) return clampClaudeThrottle(undefined);
      throw error;
    }
  }
  /** Legacy `settings.json` compatibility reader (only used before unified config initialization). */
  private readLegacyCompat(): Record<string, unknown> {
    const stamp = this.fileStamp();
    if (this.readCache && this.readCache.stamp === stamp) {
      return this.readCache.value;
    }
    const legacy = view(JSON.parse(this.raw() ?? "{}"));
    this.readCache = { stamp: this.fileStamp(), value: legacy };
    return legacy;
  }

  read() {
    if (isUnifiedConfigInitialized(this.dataDir)) {
      const machineId = this.resolveMachineId();
      const stamp = `unified|${getUnifiedConfigCacheStamp(this.dataDir, machineId)}`;
      if (this.readCache && this.readCache.stamp === stamp) return this.readCache.value;
      const committed = readCommittedUnifiedConfig(this.dataDir);
      const local = readUnifiedConfigLocal(this.dataDir, machineId);
      const projected = view(projectSafeSettingsFromUnifiedConfig(committed, local));
      this.readCache = { stamp, value: projected };
      return projected;
    }
    const legacy = this.readLegacyCompat();
    if (this.unifiedConfigOptions) {
      const local = readUnifiedConfigLocal(this.dataDir, this.resolveMachineId());
      if (local) {
        const localProjected = projectSafeSettingsFromUnifiedConfig(
          readCommittedUnifiedConfig(this.dataDir),
          local,
        );
        return view({ ...legacy, ...localProjected });
      }
    }
    return legacy;
  }
  private write(raw: string) {
    this.readCache = undefined;
    const tmp = this.file + "." + randomUUID();
    try {
      fs.writeFileSync(tmp, raw, { flag: "wx", mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  private recordUnifiedSnapshot(
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    keys: string[],
  ): string {
    const previous: Record<string, unknown> = {};
    for (const k of keys) {
      if (Object.hasOwn(before, k)) {
        previous[k] = before[k];
      }
    }
    const snapshotId = randomUUID();
    this.storage.writeJson(snapshotId + ".json", {
      mode: "unified-config",
      previous,
      keys,
      missing: false,
      afterHash: hash(JSON.stringify(after)),
      afterKeysHash: keysHash(after, keys),
    });
    pruneOldSnapshots(this.storage.dir);
    return snapshotId;
  }

  private updateLegacy(patch: SafeSettingsPatch) {
    return withModuleFileLock(this.storage, "settings.json", () => {
      const raw = this.raw(),
        data = document.parse(JSON.parse(raw ?? "{}")),
        before = view(data);
      const previous: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(patch)) {
        if (Object.hasOwn(data, k)) {
          if (JSON.stringify(before[k]) !== JSON.stringify(data[k]))
            throw fault(400, "Protected settings value");
          previous[k] = data[k];
        }
        data[k] = v && typeof v === "object" ? { ...(typeof data[k] === "object" ? data[k] : {}), ...v } : v;
      }
      const after = view(data);
      if (Object.keys(patch).some((k) => JSON.stringify(after[k]) !== JSON.stringify(data[k])))
        throw fault(400, "Protected settings value");
      const snapshotId = randomUUID(),
        keys = Object.keys(patch),
        next = JSON.stringify(data, null, 2) + "\n";
      this.storage.writeJson(snapshotId + ".json", {
        previous,
        keys,
        missing: raw === null,
        afterHash: hash(next),
        afterKeysHash: keysHash(data, keys),
      });
      pruneOldSnapshots(this.storage.dir);
      this.write(next);
      return { before, after, snapshotId };
    });
  }

  private commitSharedDomainsSync(
    machineId: string,
    buildDomains: (baseDomains: UnifiedConfigDomains) => Partial<UnifiedConfigDomains>,
    summary: string,
  ): void {
    const committed = readCommittedUnifiedConfig(this.dataDir);
    const primaryWriterMachineId = this.resolvePrimaryWriterId(committed, machineId);
    commitUnifiedConfig(this.dataDir, {
      machineId,
      primaryWriterMachineId,
      primaryWriterOnline: machineId === primaryWriterMachineId,
      callerRole: "main",
      input: {
        baseRev: committed.current?.currentRev ?? 0,
        domains: buildDomains(committed.domains),
        summary,
      },
    });
  }

  private assertCallerRoleForPatch(
    hasShared: boolean,
    hasLocal: boolean,
    opts?: SettingsMutationCallerOptions,
  ): void {
    const callerRole = opts?.callerRole ?? "main";
    if (hasShared) {
      this.assertWriteRoleAllowed(callerRole);
      return;
    }
    if (!hasLocal) return;
    const explicitRoleHeader =
      opts?.headers?.["x-syn-caller-role"] ?? opts?.headers?.["X-Syn-Caller-Role"];
    const hasExplicitRole =
      (typeof explicitRoleHeader === "string" && explicitRoleHeader.trim().length > 0) ||
      (Array.isArray(explicitRoleHeader) && explicitRoleHeader.some((v) => v.trim().length > 0));
    if (hasExplicitRole) {
      this.assertWriteRoleAllowed(callerRole);
    }
  }

  private finalizeUnifiedUpdate(
    machineId: string,
    before: Record<string, unknown>,
    patch: SafeSettingsPatch,
    hasLocal: boolean,
    localPatch: UnifiedConfigLocalPatch,
  ) {
    if (hasLocal) {
      updateUnifiedConfigLocal(this.dataDir, machineId, localPatch);
    }
    const after = this.read();
    return { before, after, snapshotId: this.recordUnifiedSnapshot(before, after, Object.keys(patch)) };
  }

  update(input: unknown) {
    const patch = this.validatePatch(input);
    if (!this.shouldUseUnifiedConfig()) {
      return this.updateLegacy(patch);
    }
    const { sharedPatch, localPatch, hasShared, hasLocal, applySharedToDomains } = splitSafeSettingsPatch(patch);
    const machineId = this.resolveMachineId();
    const before = this.read();

    if (hasShared) {
      this.commitSharedDomainsSync(
        machineId,
        (domains) => applySharedToDomains(domains),
        `Settings update: ${Object.keys(sharedPatch).join(", ")}`,
      );
    }
    return this.finalizeUnifiedUpdate(machineId, before, patch, hasLocal, localPatch);
  }

  private async commitSharedDomainsAsync(
    machineId: string,
    buildDomains: (baseDomains: UnifiedConfigDomains) => Partial<UnifiedConfigDomains>,
    summary: string,
    opts?: SettingsMutationCallerOptions,
  ): Promise<void> {
    const callerRole = opts?.callerRole ?? "main";
    this.assertWriteRoleAllowed(callerRole);
    const committed = readCommittedUnifiedConfig(this.dataDir);
    const writerState = this.unifiedConfigOptions?.getPrimaryWriterState
      ? await this.unifiedConfigOptions.getPrimaryWriterState()
      : {
          primaryWriterMachineId: this.resolvePrimaryWriterId(committed, machineId),
          primaryWriterOnline: true,
        };
    const commitInput = {
      baseRev: committed.current?.currentRev ?? 0,
      domains: buildDomains(committed.domains),
      summary,
    };
    if (machineId !== writerState.primaryWriterMachineId) {
      if (!writerState.primaryWriterOnline || !this.unifiedConfigOptions?.forwardSharedMutation) {
        throw new UnifiedConfigError("PRIMARY_WRITER_OFFLINE", PRIMARY_WRITER_OFFLINE_MESSAGE, 503, {
          machineId,
          primaryWriterMachineId: writerState.primaryWriterMachineId,
        });
      }
      await this.unifiedConfigOptions.forwardSharedMutation(commitInput, writerState.primaryNode, {
        callerRole,
        headers: opts?.headers,
      });
    } else {
      commitUnifiedConfig(this.dataDir, {
        machineId,
        primaryWriterMachineId: writerState.primaryWriterMachineId,
        primaryWriterOnline: true,
        callerRole,
        input: commitInput,
      });
    }
  }

  async updateAsync(input: unknown, opts?: SettingsMutationCallerOptions) {
    const patch = this.validatePatch(input);
    if (!this.shouldUseUnifiedConfig()) {
      return this.updateLegacy(patch);
    }
    const { sharedPatch, localPatch, hasShared, hasLocal, applySharedToDomains } = splitSafeSettingsPatch(patch);
    this.assertCallerRoleForPatch(hasShared, hasLocal, opts);
    const machineId = this.resolveMachineId();
    const before = this.read();

    if (hasShared) {
      await this.commitSharedDomainsAsync(
        machineId,
        (domains) => applySharedToDomains(domains),
        `Settings update: ${Object.keys(sharedPatch).join(", ")}`,
        opts,
      );
    }
    return this.finalizeUnifiedUpdate(machineId, before, patch, hasLocal, localPatch);
  }
  updateOpsSection(
    buildNextOps: (currentOps: Record<string, unknown>) => Record<string, unknown>,
    afterSettingsWrite?: () => void,
  ): { snapshotId: string } {
    return withModuleFileLock(this.storage, "settings.json", () => {
      const raw = this.raw(),
        data = document.parse(JSON.parse(raw ?? "{}"));
      const currentOps =
        data.ops && typeof data.ops === "object" && !Array.isArray(data.ops)
          ? (data.ops as Record<string, unknown>)
          : {};
      const nextOps = buildNextOps(currentOps);
      const previous: Record<string, unknown> = Object.hasOwn(data, "ops") ? { ops: data.ops } : {};
      const nextData = { ...data, ops: nextOps };
      const snapshotId = randomUUID();
      const nextRaw = JSON.stringify(nextData, null, 2) + "\n";
      this.storage.writeJson(snapshotId + ".json", {
        previous,
        keys: ["ops"],
        missing: raw === null,
        afterHash: hash(nextRaw),
        afterKeysHash: keysHash(nextData, ["ops"]),
      });
      pruneOldSnapshots(this.storage.dir);
      this.write(nextRaw);
      try {
        afterSettingsWrite?.();
      } catch (error) {
        if (raw === null) fs.rmSync(this.file, { force: true });
        else this.write(raw);
        fs.rmSync(this.storage.resolve(snapshotId + ".json"), { force: true });
        throw error;
      }
      return { snapshotId };
    });
  }
  private parseSnapshotId(rawSnapshot: unknown): string {
    return z
      .uuid()
      .parse(
        typeof rawSnapshot === "string"
          ? rawSnapshot
          : z.object({ snapshotId: z.uuid() }).parse(rawSnapshot).snapshotId,
      );
  }

  private buildUnifiedRestorePlan(s: z.infer<typeof snapshotSchema>) {
    const sharedRestore: SharedSafeSettingsPatch = {};
    const clearSharedKeys: SharedSafeSettingsKey[] = [];
    const localRestore: UnifiedConfigLocalPatch = {};
    let hasShared = false;
    let hasLocal = false;

    for (const key of s.keys) {
      if (SHARED_KEY_SET.has(key)) {
        hasShared = true;
        if (Object.hasOwn(s.previous, key)) {
          (sharedRestore as Record<string, unknown>)[key] = s.previous[key];
        } else {
          clearSharedKeys.push(key as SharedSafeSettingsKey);
        }
      } else if (LOCAL_KEY_SET.has(key)) {
        hasLocal = true;
        (localRestore as Record<string, unknown>)[key] = Object.hasOwn(s.previous, key)
          ? s.previous[key]
          : null;
      }
    }

    return { sharedRestore, clearSharedKeys, localRestore, hasShared, hasLocal };
  }

  private assertUnifiedSnapshotNotConflicting(s: z.infer<typeof snapshotSchema>): void {
    const currentData = this.read();
    if (s.mode === "unified-config" || s.afterKeysHash) {
      const conflict = s.afterKeysHash
        ? keysHash(currentData, s.keys) !== s.afterKeysHash
        : hash(JSON.stringify(currentData)) !== s.afterHash;
      if (conflict) throw fault(409, "Settings changed since snapshot");
      return;
    }
    const raw = this.raw();
    if (raw === null || hash(raw) !== s.afterHash) {
      throw fault(409, "Settings changed since snapshot");
    }
  }

  private restoreLegacyLocked(s: z.infer<typeof snapshotSchema>) {
    const raw = this.raw();
    if (raw === null) throw fault(409, "Settings changed since snapshot");
    const data = document.parse(JSON.parse(raw ?? "{}"));
    const conflict = s.afterKeysHash
      ? keysHash(data, s.keys) !== s.afterKeysHash
      : hash(raw) !== s.afterHash;
    if (conflict) throw fault(409, "Settings changed since snapshot");
    if (typeof s.previous.kbDir === "string") checkPath(s.previous.kbDir);
    for (const key of s.keys) {
      if (Object.hasOwn(s.previous, key)) data[key] = s.previous[key];
      else delete data[key];
    }
    if (s.missing && Object.keys(data).length === 0) {
      this.readCache = undefined;
      fs.unlinkSync(this.file);
    } else {
      this.write(JSON.stringify(data, null, 2) + "\n");
    }
    return view(data);
  }

  private prepareUnifiedRestore(s: z.infer<typeof snapshotSchema>) {
    this.assertUnifiedSnapshotNotConflicting(s);
    if (typeof s.previous.kbDir === "string") checkPath(s.previous.kbDir);
    const plan = this.buildUnifiedRestorePlan(s);
    const buildDomains = (domains: UnifiedConfigDomains) =>
      applySharedSafeSettingsPatchToDomains(domains, plan.sharedRestore, {
        replaceObjects: true,
        clearKeys: plan.clearSharedKeys,
      });
    return {
      ...plan,
      machineId: this.resolveMachineId(),
      summary: `Settings restore: ${s.keys.join(", ")}`,
      buildDomains,
    };
  }

  private finalizeUnifiedRestore(
    machineId: string,
    hasLocal: boolean,
    localRestore: UnifiedConfigLocalPatch,
  ) {
    if (hasLocal) {
      updateUnifiedConfigLocal(this.dataDir, machineId, localRestore, { replaceNotifications: true });
    }
    return this.read();
  }

  restore(rawSnapshot: unknown) {
    const id = this.parseSnapshotId(rawSnapshot);
    return withModuleFileLock(this.storage, "settings.json", () => {
      const s = this.storage.readJson(id + ".json", snapshotSchema);
      if (!s) throw fault(404, "Unknown snapshot");
      if (this.shouldUseUnifiedConfigForRestore(s)) {
        const plan = this.prepareUnifiedRestore(s);
        if (plan.hasShared) {
          this.commitSharedDomainsSync(plan.machineId, plan.buildDomains, plan.summary);
        }
        return this.finalizeUnifiedRestore(plan.machineId, plan.hasLocal, plan.localRestore);
      }
      return this.restoreLegacyLocked(s);
    });
  }

  async restoreAsync(rawSnapshot: unknown, opts?: SettingsMutationCallerOptions) {
    const id = this.parseSnapshotId(rawSnapshot);
    const s = this.storage.readJson(id + ".json", snapshotSchema);
    if (!s) throw fault(404, "Unknown snapshot");

    if (!this.shouldUseUnifiedConfigForRestore(s)) {
      return withModuleFileLock(this.storage, "settings.json", () => {
        const locked = this.storage.readJson(id + ".json", snapshotSchema);
        if (!locked) throw fault(404, "Unknown snapshot");
        return this.restoreLegacyLocked(locked);
      });
    }

    this.assertWriteRoleAllowed(opts?.callerRole ?? "main");
    const plan = this.prepareUnifiedRestore(s);
    if (plan.hasShared) {
      await this.commitSharedDomainsAsync(plan.machineId, plan.buildDomains, plan.summary, opts);
    }
    return this.finalizeUnifiedRestore(plan.machineId, plan.hasLocal, plan.localRestore);
  }
}
