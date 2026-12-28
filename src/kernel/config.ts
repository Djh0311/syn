import { withBoundedFileLock } from "../infra/gateway/moduleStorage";
import { AuthStore } from "./authStore";
import { isSqliteCorruptError, recoverCorruptKernelSqlite } from "./dbRecovery";
import { AlreadyRunningError } from "../shared/serviceUnit";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {
  hasUnifiedConfigLocal,
  isUnifiedConfigInitialized,
  projectSafeSettingsFromUnifiedConfig,
  readCommittedUnifiedConfig,
  readUnifiedConfigLocal,
} from "../infra/config/unifiedConfigStore";
import { SynHubCodeModeSettingsSchema } from "../shared/contracts/synHubCodeMode";
import { LennyResumeSettingsSchema } from "../shared/protocol/core";
import {
  KbPrimaryConfigSchema,
  KbWriteMode,
  MachineDescriptor,
  MachineNodeConfig,
  OpsSettings,
  PermissionMode,
  ReleaseFeedSettingsSchema,
} from "../shared/protocol";
import { z } from "zod";

export const defaultDataDir = () => process.env.SYN_V2_DATA_DIR || path.join(os.homedir(), ".syn-v2");
export const RuntimeSettings = z.object({
  ops: OpsSettings.optional(),
  readOnlyMode:z.boolean().optional(),
  kbDir: z.string().min(1).optional(),
  kbWriteMode: KbWriteMode.optional(),
  kbPublishRemote: z.string().min(1).optional(),
  kbPrimary: KbPrimaryConfigSchema.optional(),
  releaseFeed: ReleaseFeedSettingsSchema.optional(),
  morningDecisionHeading: z.string().min(1).optional(),
  renewalSeedFile: z.string().min(1).optional(),
  radarDir: z.string().min(1).optional(),
  gatewayBackend: z.enum(["magpie", "own", "hybrid"]).optional(),
  ownGatewayUrl: z.string().min(1).optional(),
  ownMcpUrl: z.string().min(1).optional(),
  quotaTierWeights: z.record(z.string(), z.record(z.string(), z.number().finite().positive().max(1000))).optional(),
  renewalSyncNode: z.string().min(1).optional(),
  morningOrchestratorNode: z.string().min(1).optional(),
  machineRole: z.enum(["primary", "secondary"]).optional(),
  defaultAgent: z.string().min(1).optional(),
  defaultModel: z.string().min(1).optional(),
  defaultPermissionMode: PermissionMode.optional(),
  claudeThrottle: z
    .object({
      minIntervalMs: z.number(),
      maxPerMinute: z.number(),
      maxPerHour: z.number(),
    })
    .partial()
    .optional(),
  lennyAutoResume: LennyResumeSettingsSchema.partial().optional(),
  synHubCodeMode: SynHubCodeModeSettingsSchema.partial().optional(),
  gatewayPrimaryUrl: z.string().min(1).optional(),
  gatewayRole: z.enum(["primary", "secondary", "standalone"]).optional(),
  gatewayFallbackTimeoutMs: z.number().int().min(100).max(30000).optional(),
});
export type RuntimeSettings = z.infer<typeof RuntimeSettings>;
export interface SettingsLoadIssue {
  file: string;
  at: string;
  kind: "read_error" | "json_syntax" | "non_object" | "invalid_fields";
  fatal: boolean;
  message: string;
  invalidFields: string[];
  fieldErrors?: Record<string, string>;
}
const lastSettingsLoadIssues = new Map<string, SettingsLoadIssue>();
function recordSettingsIssue(resolvedDir: string, issue: SettingsLoadIssue) {
  lastSettingsLoadIssues.set(resolvedDir, issue);
  console.error(`[syn-config] ${issue.message} (${issue.file})`);
}
export function getLastSettingsLoadIssue(dir: string = defaultDataDir()): SettingsLoadIssue | null {
  const issue = lastSettingsLoadIssues.get(path.resolve(dir));
  if (!issue) return null;
  return {
    ...issue,
    invalidFields: [...issue.invalidFields],
    ...(issue.fieldErrors ? { fieldErrors: { ...issue.fieldErrors } } : {}),
  };
}
export function isFatalKbSettingsIssue(issue: SettingsLoadIssue | null): issue is SettingsLoadIssue {
  if (!issue) return false;
  return (
    issue.fatal ||
    issue.invalidFields.includes("kbDir") ||
    issue.invalidFields.includes("kbPrimary")
  );
}
export function getFatalKbSettingsIssue(dir: string = defaultDataDir()): SettingsLoadIssue | null {
  loadRuntimeSettings(dir);
  const issue = getLastSettingsLoadIssue(dir);
  return isFatalKbSettingsIssue(issue) ? issue : null;
}
export function isRenewalSyncOwner(
  dir: string,
  machine: Pick<MachineDescriptor, "machineId" | "osKind">,
): boolean {
  if (isReadOnlyMachine(dir)) return false;
  const settings = loadRuntimeSettings(dir);
  const node = settings.renewalSyncNode?.trim();
  if (node) {
    if (node === "local") return true;
    if (node === "remote") return false;
    return node === machine.machineId;
  }
  if (settings.machineRole) {
    return settings.machineRole === "primary";
  }
  return true;
}

/**
 * Determine whether this kernel node owns the automatic 08:00 (Asia/Shanghai) Morning Briefing
 * schedule. Per Phase 1 confirmation spec, Mac (`osKind === "darwin"`) is the default
 * single owner in dual-machine production so Mac and WSL never double-trigger at 08:00.
 */
export function isMorningOrchestratorOwner(
  dir: string,
  machine: Pick<MachineDescriptor, "machineId" | "osKind">,
): boolean {
  if (isReadOnlyMachine(dir)) return false;
  const settings = loadRuntimeSettings(dir);
  const node = process.env.SYN_MORNING_ORCHESTRATOR_NODE?.trim() || settings.morningOrchestratorNode?.trim();
  if (node) {
    if (node === "local") return true;
    if (node === "remote") return false;
    return node === machine.machineId;
  }
  if (process.env.SYN_ENABLE_MORNING_CRON_TEST === "1") return true;
  if (settings.machineRole) {
    return settings.machineRole === "primary";
  }
  return machine.osKind === "mac";
}

export function resolveKbWriteMode(dir: string = defaultDataDir()): KbWriteMode {
  if (isReadOnlyMachine(dir)) return "read-only";
  const envMode = process.env.SYN_V2_KB_WRITE_MODE?.trim();
  if (envMode === "read-only" || envMode === "sync-publish") return envMode;
  if (loadRuntimeSettings(dir).kbWriteMode === "read-only") return "read-only";
  return "sync-publish";
}
function resolveMachineIdForRuntimeSettings(
  resolvedDir: string,
  explicitMachineId?: string,
  fallbackPrimaryId?: string,
): string | undefined {
  const trimmed = explicitMachineId?.trim();
  if (trimmed) return trimmed;
  const machineFile = path.join(resolvedDir, "machine.json");
  if (fs.existsSync(machineFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(machineFile, "utf8")) as { machineId?: unknown };
      if (typeof parsed?.machineId === "string" && parsed.machineId.trim()) {
        return parsed.machineId.trim();
      }
    } catch (err) {
      console.warn("[syn-config] 读取 machine.json 失败，使用默认主写机 ID:", err);
    }
  }
  return fallbackPrimaryId?.trim() || undefined;
}

function overlayUnifiedRuntimeSettings(
  resolvedDir: string,
  base: Record<string, unknown>,
  explicitMachineId?: string,
): RuntimeSettings {
  const initialized = isUnifiedConfigInitialized(resolvedDir);
  try {
    const committed = initialized ? readCommittedUnifiedConfig(resolvedDir) : null;
    const machineId = resolveMachineIdForRuntimeSettings(
      resolvedDir,
      explicitMachineId,
      committed?.current?.primaryWriterMachineId,
    );
    const hasLocal = Boolean(machineId && hasUnifiedConfigLocal(resolvedDir, machineId));
    if (!initialized && !hasLocal) {
      return base as RuntimeSettings;
    }
    const local = hasLocal && machineId ? readUnifiedConfigLocal(resolvedDir, machineId) : null;
    const merged: Record<string, unknown> = { ...base };

    if (committed) {
      const projected = projectSafeSettingsFromUnifiedConfig(committed, local);
      const projectedKeys = [
        "kbDir",
        "kbWriteMode",
        "kbPublishRemote",
        "defaultAgent",
        "defaultModel",
        "defaultPermissionMode",
        "claudeThrottle",
        "lennyAutoResume",
        "synHubCodeMode",
        "gatewayPrimaryUrl",
        "gatewayRole",
        "gatewayFallbackTimeoutMs",
      ] as const;
      for (const key of projectedKeys) {
        const val = projected[key];
        if (val !== undefined) {
          merged[key] = val;
        }
      }

      const releaseFeed = committed.domains["entries-and-connections"].releaseFeed;
      if (releaseFeed !== undefined) merged.releaseFeed = releaseFeed;
      const heading = committed.domains["roles-and-preferences"].preferences.morningDecisionHeading;
      if (heading !== undefined) merged.morningDecisionHeading = heading;
      const morningNode = committed.domains["runtime-and-automation"].automation.morningOrchestratorNode;
      if (morningNode !== undefined) merged.morningOrchestratorNode = morningNode;
      const renewalNode = committed.domains["runtime-and-automation"].automation.renewalSyncNode;
      if (renewalNode !== undefined) merged.renewalSyncNode = renewalNode;
    } else if (local) {
      // Secondary offline before initial shared mirror: local/<machineId>.json is still authoritative for local keys.
      if (local.kbDir !== undefined) merged.kbDir = local.kbDir;
      if (local.kbWriteMode !== undefined) merged.kbWriteMode = local.kbWriteMode;
      if (local.kbPublishRemote !== undefined) merged.kbPublishRemote = local.kbPublishRemote;
      if (local.claudeOfficialStopped !== undefined) merged.claudeOfficialStopped = local.claudeOfficialStopped;
      if (local.gatewayPrimaryUrl !== undefined) merged.gatewayPrimaryUrl = local.gatewayPrimaryUrl;
      if (local.gatewayRole !== undefined) merged.gatewayRole = local.gatewayRole;
      if (local.gatewayFallbackTimeoutMs !== undefined) {
        merged.gatewayFallbackTimeoutMs = local.gatewayFallbackTimeoutMs;
      }
    }

    return merged as RuntimeSettings;
  } catch (err) {
    console.warn("[syn-config] 读取统一配置覆盖 RuntimeSettings 失败，沿用旧 settings.json:", err);
    return base as RuntimeSettings;
  }
}

export function loadRuntimeSettings(
  dir: string = defaultDataDir(),
  opts?: { machineId?: string },
): RuntimeSettings {
  const resolvedDir = path.resolve(dir);
  const file = path.join(resolvedDir, "settings.json");
  if (!fs.existsSync(file)) {
    lastSettingsLoadIssues.delete(resolvedDir);
    return overlayUnifiedRuntimeSettings(resolvedDir, {}, opts?.machineId);
  }
  let rawText: string;
  try {
    rawText = fs.readFileSync(file, "utf8");
  } catch (error) {
    recordSettingsIssue(resolvedDir, {
      file,
      at: new Date().toISOString(),
      kind: "read_error",
      fatal: true,
      message: `读取 settings.json 失败: ${error instanceof Error ? error.message : String(error)}`,
      invalidFields: [],
    });
    return overlayUnifiedRuntimeSettings(resolvedDir, {}, opts?.machineId);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch (error) {
    recordSettingsIssue(resolvedDir, {
      file,
      at: new Date().toISOString(),
      kind: "json_syntax",
      fatal: true,
      message: `settings.json JSON 语法损坏: ${error instanceof Error ? error.message : String(error)}`,
      invalidFields: [],
    });
    return overlayUnifiedRuntimeSettings(resolvedDir, {}, opts?.machineId);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    recordSettingsIssue(resolvedDir, {
      file,
      at: new Date().toISOString(),
      kind: "non_object",
      fatal: true,
      message: "settings.json 顶层必须是 JSON 对象",
      invalidFields: [],
    });
    return overlayUnifiedRuntimeSettings(resolvedDir, {}, opts?.machineId);
  }
  const source = raw as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  const invalidFields: string[] = [];
  const fieldErrors: Record<string, string> = {};

  if ("kbPrimary" in source && source.kbPrimary !== undefined) {
    const parsedPrimary = KbPrimaryConfigSchema.safeParse(source.kbPrimary);
    if (parsedPrimary.success) {
      result.kbPrimary = parsedPrimary.data;
    } else {
      invalidFields.push("kbPrimary");
      fieldErrors.kbPrimary = parsedPrimary.error.issues
        .map((issue) => `${issue.path.join(".") || "kbPrimary"}: ${issue.message}`)
        .join("; ");
    }
  }

  for (const [key, fieldSchema] of Object.entries(RuntimeSettings.shape)) {
    if (key === "kbPrimary" || !(key in source) || source[key] === undefined) continue;
    const parsedField = fieldSchema.safeParse(source[key]);
    if (parsedField.success) {
      if (parsedField.data !== undefined) result[key] = parsedField.data;
    } else {
      invalidFields.push(key);
      fieldErrors[key] = parsedField.error.issues
        .map((issue) => `${issue.path.join(".") || key}: ${issue.message}`)
        .join("; ");
    }
  }

  if (invalidFields.length > 0) {
    recordSettingsIssue(resolvedDir, {
      file,
      at: new Date().toISOString(),
      kind: "invalid_fields",
      fatal: false,
      message: `settings.json 部分字段校验失败，已忽略损坏字段: ${invalidFields.join(", ")}`,
      invalidFields,
      fieldErrors,
    });
  } else {
    lastSettingsLoadIssues.delete(resolvedDir);
  }
  return overlayUnifiedRuntimeSettings(resolvedDir, result, opts?.machineId);
}
const readOnlyMachineCache = new Map<string, { stamp: string; value: boolean; checkedAt: number }>();
function statStampForConfig(file: string): string {
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    return st ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
  } catch {
    return "error";
  }
}
export function isReadOnlyMachine(dir: string) {
  if (process.env.SYN_V2_READONLY_MACHINE === "1") return true;
  const resolved = path.resolve(dir);
  const allowMemo = !process.env.VITEST && process.env.NODE_ENV !== "test";
  if (allowMemo) {
    const hit = readOnlyMachineCache.get(resolved);
    if (hit && Date.now() - hit.checkedAt < 200) return hit.value;
  }
  const stamp = allowMemo
    ? `${statStampForConfig(path.join(resolved, "settings.json"))}|${statStampForConfig(path.join(resolved, "machine.json"))}`
    : "";
  if (stamp) {
    const hit = readOnlyMachineCache.get(resolved);
    if (hit && hit.stamp === stamp) {
      hit.checkedAt = Date.now();
      return hit.value;
    }
  }
  let value = false;
  let decided = false;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      console.error("[syn-config] settings.json 顶层非对象，按只读保护处理");
      value = true;
      decided = true;
    } else {
      const ro = (parsed as { readOnlyMode?: unknown }).readOnlyMode;
      if (ro === true) {
        value = true;
        decided = true;
      } else if (ro !== undefined && typeof ro !== "boolean") {
        console.error("[syn-config] settings.json readOnlyMode 字段异常，按只读保护处理");
        value = true;
        decided = true;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[syn-config] 读取 settings.json 判断只读模式失败，按只读保护处理:", error);
      value = true;
      decided = true;
    }
  }
  if (!decided) {
    try {
      const identity = JSON.parse(fs.readFileSync(path.join(dir, "machine.json"), "utf8"));
      value = identity.readOnlyMode === true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error("[syn-config] machine.json 损坏或不可读，拒绝静默降级为只读:", error);
        throw error;
      }
      value = false;
    }
  }
  if (stamp) {
    if (readOnlyMachineCache.size >= 32 && !readOnlyMachineCache.has(resolved)) {
      const oldest = readOnlyMachineCache.keys().next().value;
      if (oldest !== undefined) readOnlyMachineCache.delete(oldest);
    }
    readOnlyMachineCache.set(resolved, { stamp, value, checkedAt: Date.now() });
  }
  return value;
}
export function saveJson(file: string, data: unknown) {
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
  fs.renameSync(tmp, file);
  readOnlyMachineCache.delete(path.dirname(path.resolve(file)));
}
export function saveKernelNodes(dir: string, nodes: MachineNodeConfig[]) {
  const configs = MachineNodeConfig.array().parse(nodes).map(node => ({
    ...node, baseUrl: new URL(node.baseUrl).origin, token: node.isLocal ? "" : node.token,
  }));
  if (new Set(configs.map(n => n.nodeId)).size !== configs.length || configs.filter(n => n.isLocal).length > 1)
    throw Object.assign(Error("Conflicting machine nodes"), { status: 400 });
  saveJson(path.join(dir, "nodes.json"), configs);
  return configs;
}
export function migrateLegacyKernelNodes(dir: string): void {
  const file = path.join(dir, "nodes.json");
  const legacy = path.join(dir, "desktop-nodes.json");
  if (fs.existsSync(file) || !fs.existsSync(legacy) || isReadOnlyMachine(dir)) return;
  const nodes = MachineNodeConfig.array().parse(JSON.parse(fs.readFileSync(legacy, "utf8")));
  if (nodes.some((n) => !n.isLocal)) saveKernelNodes(dir, nodes);
}
export function loadKernelNodes(dir: string, _readOnly = false): MachineNodeConfig[] {
  const file = path.join(dir, "nodes.json");
  const legacy = path.join(dir, "desktop-nodes.json");
  if (fs.existsSync(file))
    return MachineNodeConfig.array().parse(JSON.parse(fs.readFileSync(file, "utf8")));
  if (fs.existsSync(legacy)) {
    const nodes = MachineNodeConfig.array().parse(JSON.parse(fs.readFileSync(legacy, "utf8")));
    return nodes.map((n) => (n.isLocal ? { ...n, token: "" } : n));
  }
  return [];
}

export const backupStagePath = (dir: string) => path.join(dir, ".syn-backup-stage");

export function acquireLock(dir: string) {
  // A restore can start between the startup preflight and the SQLite lock.
  const stage = backupStagePath(dir);
  return withBoundedFileLock(stage + ".lock", () => {
    if (fs.lstatSync(stage, { throwIfNoEntry: false }))
      throw Error("备份恢复正在进行或尚未完成，拒绝打开内核数据库：" + stage);
    return acquireKernelLock(dir);
  });
}

function acquireKernelLock(dir: string) {
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  fs.chmodSync(dir, 0o700);
  const lock = path.join(dir, "kernel.lock");
  // SQLite serializes stale-PID checks across contenders and releases its
  // transaction lock even if the claimant dies during recovery.
  const openGuard = () => {
    const conn = new DatabaseSync(path.join(dir, "kernel.sqlite"));
    try {
      conn.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
      return conn;
    } catch (err) {
      try {
        conn.close();
      } catch (closeErr) {
        console.warn("[syn-config] 关闭损坏锁库连接失败:", closeErr);
      }
      throw err;
    }
  };
  let guard: DatabaseSync;
  try {
    guard = openGuard();
  } catch (err) {
    if (!isSqliteCorruptError(err)) throw err;
    recoverCorruptKernelSqlite(dir, err);
    guard = openGuard();
  }
  try {
    const bootedAt = Math.round(Date.now() / 1000 - os.uptime());
    if (fs.existsSync(lock)) {
      let owner: unknown;
      let corruptReason: string | undefined;
      try {
        owner = JSON.parse(fs.readFileSync(lock, "utf8"));
      } catch (err) {
        if (err instanceof SyntaxError) {
          corruptReason = `JSON 解析失败 (${err.message})`;
        } else {
          throw err;
        }
      }
      if (!corruptReason) {
        const record = owner && typeof owner === "object" ? (owner as { pid?: unknown; bootedAt?: unknown }) : undefined;
        const pid = typeof owner === "number" ? owner : record?.pid;
        if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
          corruptReason = `PID 非法 (${String(pid)})`;
        } else {
          const previousBoot =
            typeof record?.bootedAt === "number" &&
            Number.isFinite(record.bootedAt) &&
            Math.abs(record.bootedAt - bootedAt) > 120;
          if (!previousBoot) {
            try {
              process.kill(pid, 0);
              throw new AlreadyRunningError("Kernel already running");
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
            }
          }
        }
      }
      if (corruptReason) {
        console.warn(`[syn-config] 检测到损坏或截断的 kernel.lock（${corruptReason}），视同陈旧锁覆盖重建: ${lock}`);
      }
    }
    saveJson(lock, { pid: process.pid, bootedAt });
  } finally {
    guard.close();
  }
  return () => fs.unlinkSync(lock);
}
let cachedWslDistro: string | null | undefined;
export function detectWslDistro(): string | undefined {
  if (process.env.WSL_DISTRO_NAME) return process.env.WSL_DISTRO_NAME;
  if (cachedWslDistro !== undefined) return cachedWslDistro ?? undefined;
  try {
    const out = execFileSync("wslpath", ["-w", "/"], { encoding: "utf8", timeout: 1500 }).trim();
    const match = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)/i.exec(out);
    cachedWslDistro = match?.[1] && /^[\w.-]+$/.test(match[1]) ? match[1] : null;
  } catch {
    cachedWslDistro = null;
  }
  return cachedWslDistro ?? undefined;
}
export function resetWslDistroCacheForTest() {
  cachedWslDistro = undefined;
}
export function configure(dir: string, initialToken?: string) {
  const machineFile = path.join(dir, "machine.json");
  if (!fs.existsSync(machineFile)) {
    const hostname = os.hostname();
    const wsl =
      /microsoft/i.test(os.release()) ||
      (process.platform === "linux" &&
        fs.existsSync("/proc/version") &&
        /microsoft/i.test(fs.readFileSync("/proc/version", "utf8")));
    const osKind = wsl
      ? "wsl"
      : process.platform === "darwin"
        ? "mac"
        : process.platform === "win32"
          ? "win"
          : "linux";
    saveJson(machineFile, {
      machineId: randomUUID(),
      hostname,
      osKind,
      displayName: wsl ? "台式机 · WSL" : osKind === "mac" ? "Mac" : hostname,
    });
  }
  const machine = MachineDescriptor.parse(JSON.parse(fs.readFileSync(machineFile, "utf8")));
  if (machine.osKind === "wsl") {
    const distro = detectWslDistro();
    if (distro) machine.wslDistro = distro;
    try {
      const user = os.userInfo().username;
      if (user && /^[A-Za-z0-9._-]+$/.test(user) && user !== "." && user !== "..") machine.wslUser = user;
    } catch { /* Optional user lookup. */ }
  }
  const authFile = path.join(dir, "auth.json");
  const initialized = !fs.existsSync(authFile);
  const authStore = new AuthStore(dir, machine.machineId, initialToken);
  if (!isReadOnlyMachine(dir)) migrateLegacyKernelNodes(dir);
  return { machine, initialized, authFile, authStore,
    accepts: (token: string) => authStore.accepts(token),
    revoke: (token: string) => { authStore.revokeToken(token); },
  };
}
