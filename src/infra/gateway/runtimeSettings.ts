import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { SynHubCodeModeSettingsSchema } from "../../shared/contracts/synHubCodeMode";
import { KbPrimaryConfigSchema, KbWriteMode, OpsSettings } from "../../shared/protocol";
import {
  hasUnifiedConfigLocal,
  isUnifiedConfigInitialized,
  readCommittedUnifiedConfig,
  readUnifiedConfigLocal,
} from "../config/unifiedConfigStore";

export const defaultDataDir = () => process.env.SYN_V2_DATA_DIR || path.join(os.homedir(), ".syn-v2");

export const GatewayRuntimeSettings = z.object({
  ops: OpsSettings.optional(),
  readOnlyMode: z.boolean().optional(),
  kbDir: z.string().min(1).optional(),
  kbWriteMode: KbWriteMode.optional(),
  kbPublishRemote: z.string().min(1).optional(),
  kbPrimary: KbPrimaryConfigSchema.optional(),
  radarDir: z.string().min(1).optional(),
  gatewayBackend: z.literal("own").optional(),
  ownGatewayUrl: z.string().min(1).optional(),
  ownMcpUrl: z.string().min(1).optional(),
  quotaTierWeights: z.record(z.string(), z.record(z.string(), z.number().finite().positive().max(1000))).optional(),
  claudeOfficialStopped: z.boolean().optional(),
  gatewayPrimaryUrl: z.string().min(1).optional(),
  gatewayRole: z.enum(["primary", "secondary", "standalone"]).optional(),
  gatewayFallbackTimeoutMs: z.number().int().min(100).max(30000).optional(),
  synHubCodeMode: SynHubCodeModeSettingsSchema.partial().optional(),
});
export type GatewayRuntimeSettings = z.infer<typeof GatewayRuntimeSettings>;

export type GatewaySettingsErrorCode =
  | "SETTINGS_READ_ERROR"
  | "SETTINGS_CORRUPT_JSON"
  | "SETTINGS_INVALID_ROOT"
  | "SETTINGS_INVALID_READONLY_MODE";

export class GatewayRuntimeSettingsError extends Error {
  readonly status = 500;
  readonly statusCode = 500;
  readonly failClosedReadOnly = true;

  constructor(
    readonly code: GatewaySettingsErrorCode,
    readonly file: string,
    message: string,
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "GatewayRuntimeSettingsError";
  }
}

export interface GatewayRuntimeSettingsLoadResult {
  ok: boolean;
  settings: GatewayRuntimeSettings;
  error?: GatewayRuntimeSettingsError;
  invalidFields: string[];
}

function resolveGatewayMachineId(resolvedDir: string, fallbackPrimaryId?: string): string | undefined {
  const machineFile = path.join(resolvedDir, "machine.json");
  if (fs.existsSync(machineFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(machineFile, "utf8")) as { machineId?: unknown };
      if (typeof parsed?.machineId === "string" && parsed.machineId.trim()) {
        return parsed.machineId.trim();
      }
    } catch (err) {
      console.warn("[gatewayRuntimeSettings] 读取 machine.json 失败，使用默认主写机 ID:", err);
    }
  }
  return fallbackPrimaryId?.trim() || undefined;
}

function overlayUnifiedGatewayRuntimeSettings(
  resolvedDir: string,
  base: GatewayRuntimeSettings,
): GatewayRuntimeSettings {
  const initialized = isUnifiedConfigInitialized(resolvedDir);
  try {
    const committed = initialized ? readCommittedUnifiedConfig(resolvedDir) : null;
    const machineId = resolveGatewayMachineId(resolvedDir, committed?.current?.primaryWriterMachineId);
    const hasLocal = Boolean(machineId && hasUnifiedConfigLocal(resolvedDir, machineId));
    if (!initialized && !hasLocal) return base;
    const out: GatewayRuntimeSettings = { ...base };
    const codeMode = committed?.domains["runtime-and-automation"].synHubCodeMode;
    if (codeMode !== undefined) {
      out.synHubCodeMode = { ...codeMode };
    }
    const local = hasLocal && machineId ? readUnifiedConfigLocal(resolvedDir, machineId) : null;
    if (local) {
      if (local.kbDir !== undefined) out.kbDir = local.kbDir;
      if (local.kbWriteMode !== undefined) out.kbWriteMode = local.kbWriteMode;
      if (local.kbPublishRemote !== undefined) out.kbPublishRemote = local.kbPublishRemote;
      if (local.claudeOfficialStopped !== undefined) out.claudeOfficialStopped = local.claudeOfficialStopped;
      if (local.gatewayPrimaryUrl !== undefined) out.gatewayPrimaryUrl = local.gatewayPrimaryUrl;
      if (local.gatewayRole !== undefined) out.gatewayRole = local.gatewayRole;
      if (local.gatewayFallbackTimeoutMs !== undefined) {
        out.gatewayFallbackTimeoutMs = local.gatewayFallbackTimeoutMs;
      }
    }
    return out;
  } catch (err) {
    console.warn("[gatewayRuntimeSettings] 读取统一配置覆盖失败，沿用 settings.json:", err);
    return base;
  }
}

export function loadGatewayRuntimeSettingsWithStatus(
  dir: string = defaultDataDir(),
): GatewayRuntimeSettingsLoadResult {
  const resolvedDir = path.resolve(dir);
  const file = path.join(resolvedDir, "settings.json");

  let rawText: string;
  try {
    rawText = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, settings: overlayUnifiedGatewayRuntimeSettings(resolvedDir, {}), invalidFields: [] };
    }
    return {
      ok: false,
      settings: { readOnlyMode: true },
      error: new GatewayRuntimeSettingsError(
        "SETTINGS_READ_ERROR",
        file,
        `读取 settings.json 失败: ${err instanceof Error ? err.message : String(err)}`,
        err,
      ),
      invalidFields: [],
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      settings: { readOnlyMode: true },
      error: new GatewayRuntimeSettingsError(
        "SETTINGS_CORRUPT_JSON",
        file,
        `settings.json JSON 语法损坏: ${err instanceof Error ? err.message : String(err)}`,
        err,
      ),
      invalidFields: [],
    };
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      settings: { readOnlyMode: true },
      error: new GatewayRuntimeSettingsError(
        "SETTINGS_INVALID_ROOT",
        file,
        "settings.json 顶层必须是 JSON 对象",
      ),
      invalidFields: [],
    };
  }

  const source = raw as Record<string, unknown>;
  if ("readOnlyMode" in source && source.readOnlyMode !== undefined && typeof source.readOnlyMode !== "boolean") {
    return {
      ok: false,
      settings: { readOnlyMode: true },
      error: new GatewayRuntimeSettingsError(
        "SETTINGS_INVALID_READONLY_MODE",
        file,
        "settings.json 中 readOnlyMode 字段类型无效，已强制进入只读保护",
      ),
      invalidFields: ["readOnlyMode"],
    };
  }

  const result: Record<string, unknown> = {};
  const invalidFields: string[] = [];
  for (const [key, fieldSchema] of Object.entries(GatewayRuntimeSettings.shape)) {
    if (!(key in source) || source[key] === undefined) continue;
    const rawValue =
      key === "gatewayBackend" && (source[key] === "magpie" || source[key] === "hybrid")
        ? "own"
        : source[key];
    const parsedField = fieldSchema.safeParse(rawValue);
    if (parsedField.success && parsedField.data !== undefined) {
      result[key] = parsedField.data;
    } else {
      invalidFields.push(key);
    }
  }
  return {
    ok: true,
    settings: overlayUnifiedGatewayRuntimeSettings(resolvedDir, result as GatewayRuntimeSettings),
    invalidFields,
  };
}

/**
 * Loads gateway runtime settings.
 * Fail-closed: NEVER swallows corrupt/unreadable `settings.json` into `{}` (which would disable `readOnlyMode: true`).
 * Throws `GatewayRuntimeSettingsError` with structured `code` when `settings.json` exists but cannot be parsed.
 */
export function loadGatewayRuntimeSettings(dir: string = defaultDataDir()): GatewayRuntimeSettings {
  const loaded = loadGatewayRuntimeSettingsWithStatus(dir);
  if (!loaded.ok && loaded.error) {
    throw loaded.error;
  }
  return loaded.settings;
}

export function isGatewayReadOnly(dir: string = defaultDataDir()): boolean {
  const loaded = loadGatewayRuntimeSettingsWithStatus(dir);
  return !loaded.ok || loaded.settings.readOnlyMode === true;
}
