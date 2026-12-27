import fs from "node:fs";
import path from "node:path";
import {
  SharedMcpConnectionConfigSchema,
  UNIFIED_CONFIG_LOCAL_SETTINGS_KEYS,
  UNIFIED_CONFIG_SHARED_SETTINGS_KEYS,
  createDefaultUnifiedConfigDomains,
  findPlaintextSecretViolation,
  type UnifiedConfigDomains,
  type UnifiedConfigLocalPatch,
} from "../../shared/contracts/unifiedConfig";
import {
  KB_DIRECT_WRITE_PROTECTED_DOCS,
  ReleaseFeedSettingsSchema,
  SafeSettings,
  type SafeSettingsPatch,
} from "../../shared/protocol/core";
import { ProjectToolsDeclaration } from "../../shared/protocol/crossProject";
import { readMcpOverrides } from "../gateway/mcpRemoteSyncStore";
import { stripRetiredGlobalRuleBlocks } from "./globalRulesDistribute";
import {
  UnifiedConfigError,
  commitUnifiedConfig,
  isUnifiedConfigInitialized,
  readCommittedUnifiedConfig,
  readUnifiedConfigLocal,
  splitSafeSettingsPatch,
  updateUnifiedConfigLocal,
} from "./unifiedConfigStore";

export interface UnifiedConfigMigrationOptions {
  machineId: string;
  primaryWriterMachineId: string | null;
  readOnly?: boolean;
  /**
   * When true (used by automatic kernel boot), skip bootstrapping `rev=1` on a brand-new
   * empty `dataDir` with no legacy config files so uninitialized flows remain at `rev=0`.
   */
  onlyIfLegacyPresent?: boolean;
}

export interface UnifiedConfigMigrationResult {
  migrated: boolean;
  alreadyInitialized?: boolean;
  skippedReason?: string;
  rev?: number;
  sources?: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readJsonObjectSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch (err) {
    console.warn(`[unifiedConfigMigration] 跳过损坏或不可读的旧配置文件 (${filePath}):`, err);
    return null;
  }
}

function nonEmptyTrimmed(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  return trimmed;
}

/**
 * Recursively strips any leaf field flagged by `findPlaintextSecretViolation` so legacy
 * migration never crashes on accidental plaintext credentials and never writes secrets
 * into `modules/config/`.
 */
function stripPlaintextSecretFields<T>(value: T, pathPrefix = ""): T {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return (findPlaintextSecretViolation(value, pathPrefix) ? undefined : value) as T;
  }
  if (Array.isArray(value)) {
    return value
      .map((item, idx) => stripPlaintextSecretFields(item, `${pathPrefix}[${idx}]`))
      .filter((item) => item !== undefined) as unknown as T;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = pathPrefix ? `${pathPrefix}.${k}` : k;
      if (findPlaintextSecretViolation({ [k]: v }, pathPrefix) !== null) {
        if (v && typeof v === "object") {
          const cleaned = stripPlaintextSecretFields(v, nextPath);
          if (findPlaintextSecretViolation({ [k]: cleaned }, pathPrefix) === null) {
            out[k] = cleaned;
          }
        }
        continue;
      }
      out[k] = v;
    }
    return out as T;
  }
  return value;
}

/**
 * Read-only extraction of the 14 machine-local SafeSettings keys from legacy `settings.json`,
 * filling ONLY keys that are currently `undefined` in `local/<machineId>.json`.
 * Never overwrites existing `cliPaths` or already-set local values; zero disk writes when nothing is missing.
 */
function backfillMissingLocalSettings(resolvedDir: string, machineId: string): boolean {
  const rawSettings = readJsonObjectSafe(path.join(resolvedDir, "settings.json"));
  if (!rawSettings) return false;

  const existingLocal = readUnifiedConfigLocal(resolvedDir, machineId);
  const missingPatch: UnifiedConfigLocalPatch = {};
  let hasMissing = false;

  for (const key of UNIFIED_CONFIG_LOCAL_SETTINGS_KEYS) {
    if (existingLocal && existingLocal[key] !== undefined) continue;
    if (!Object.hasOwn(rawSettings, key) || rawSettings[key] === undefined) continue;
    const schema = SafeSettings.shape[key];
    const parsed = schema.safeParse(rawSettings[key]);
    if (!parsed.success || parsed.data === undefined) continue;
    if (findPlaintextSecretViolation(parsed.data, `local.${key}`) !== null) continue;
    (missingPatch as Record<string, unknown>)[key] = parsed.data;
    hasMissing = true;
  }

  if (!hasMissing) return false;
  const sanitized = stripPlaintextSecretFields(missingPatch, "local");
  if (Object.keys(sanitized).length === 0) return false;
  updateUnifiedConfigLocal(resolvedDir, machineId, sanitized);
  return true;
}

/**
 * Strictly idempotent, one-way migration from legacy config files into `<dataDir>/modules/config/`.
 * - Never writes or modifies any legacy file.
 * - Never runs on read-only machines.
 * - Step 1 (shared 4 domains): runs ONLY on the primary writer when `!isUnifiedConfigInitialized`.
 * - Step 2 (machine-local 14 keys): runs on any non-read-only machine (including secondaries and
 *   hosts with existing `cliPaths`), filling only keys missing in `local/<machineId>.json`.
 */
export async function ensureUnifiedConfigMigrated(
  dataDir: string,
  opts: UnifiedConfigMigrationOptions,
): Promise<UnifiedConfigMigrationResult> {
  if (opts.readOnly) {
    return { migrated: false, skippedReason: "read-only" };
  }
  const machineId = opts.machineId.trim();
  if (!machineId) {
    return { migrated: false, skippedReason: "missing-machine-id" };
  }
  const resolvedDir = path.resolve(dataDir);

  if (isUnifiedConfigInitialized(resolvedDir)) {
    backfillMissingLocalSettings(resolvedDir, machineId);
    return { migrated: false, alreadyInitialized: true };
  }

  if (opts.primaryWriterMachineId === null) {
    backfillMissingLocalSettings(resolvedDir, machineId);
    return { migrated: false, skippedReason: "primary-writer-undetermined" };
  }
  const primaryWriterMachineId = opts.primaryWriterMachineId.trim();
  if (!primaryWriterMachineId) {
    return { migrated: false, skippedReason: "missing-machine-id" };
  }
  if (machineId !== primaryWriterMachineId) {
    backfillMissingLocalSettings(resolvedDir, machineId);
    return { migrated: false, skippedReason: "not-primary-writer" };
  }

  const sources: string[] = [];
  let domains: UnifiedConfigDomains = createDefaultUnifiedConfigDomains();
  domains["roles-and-preferences"].primaryWriterMachineId = primaryWriterMachineId;
  domains.permissions.protectedKbDocs = [...KB_DIRECT_WRITE_PROTECTED_DOCS];

  // 1. Read-only import from `<dataDir>/settings.json` (never imports `ops` or secrets)
  const rawSettings = readJsonObjectSafe(path.join(resolvedDir, "settings.json"));
  if (rawSettings) {
    const safeCandidate: SafeSettingsPatch = {};
    const allSafeKeys = [
      ...UNIFIED_CONFIG_SHARED_SETTINGS_KEYS,
      ...UNIFIED_CONFIG_LOCAL_SETTINGS_KEYS,
    ] as const;

    let importedFromSettings = false;
    for (const key of allSafeKeys) {
      if (!Object.hasOwn(rawSettings, key) || rawSettings[key] === undefined) continue;
      const schema = SafeSettings.shape[key];
      const parsed = schema.safeParse(rawSettings[key]);
      if (!parsed.success || parsed.data === undefined) continue;
      if (findPlaintextSecretViolation(parsed.data, key) !== null) continue;
      (safeCandidate as Record<string, unknown>)[key] = parsed.data;
      importedFromSettings = true;
    }

    const split = splitSafeSettingsPatch(safeCandidate);
    if (split.hasShared) {
      const domainPatch = split.applySharedToDomains(domains, { replaceObjects: true });
      domains = { ...domains, ...domainPatch };
    }

    // RuntimeSettings shared fields (`releaseFeed`, `morningDecisionHeading`, `morningOrchestratorNode`, `renewalSyncNode`)
    if (rawSettings.releaseFeed !== undefined) {
      const parsedFeed = ReleaseFeedSettingsSchema.safeParse(rawSettings.releaseFeed);
      if (parsedFeed.success && findPlaintextSecretViolation(parsedFeed.data, "releaseFeed") === null) {
        domains["entries-and-connections"].releaseFeed = parsedFeed.data;
        importedFromSettings = true;
      }
    }
    const morningHeading = nonEmptyTrimmed(rawSettings.morningDecisionHeading, 240);
    if (morningHeading && findPlaintextSecretViolation(morningHeading, "morningDecisionHeading") === null) {
      domains["roles-and-preferences"].preferences.morningDecisionHeading = morningHeading;
      importedFromSettings = true;
    }
    const morningNode = nonEmptyTrimmed(rawSettings.morningOrchestratorNode, 128);
    if (morningNode && findPlaintextSecretViolation(morningNode, "morningOrchestratorNode") === null) {
      domains["runtime-and-automation"].automation.morningOrchestratorNode = morningNode;
      importedFromSettings = true;
    }
    const renewalNode = nonEmptyTrimmed(rawSettings.renewalSyncNode, 128);
    if (renewalNode && findPlaintextSecretViolation(renewalNode, "renewalSyncNode") === null) {
      domains["runtime-and-automation"].automation.renewalSyncNode = renewalNode;
      importedFromSettings = true;
    }

    if (importedFromSettings) {
      sources.push("settings.json");
    }
  }

  // 2. Read-only import from `<dataDir>/modules/project-tools/config.json`
  const rawProjectTools = readJsonObjectSafe(path.join(resolvedDir, "modules", "project-tools", "config.json"));
  if (rawProjectTools) {
    let importedProjectTools = 0;
    for (const [projectId, rawDecl] of Object.entries(rawProjectTools)) {
      const parsed = ProjectToolsDeclaration.safeParse(rawDecl);
      if (!parsed.success) continue;
      if (findPlaintextSecretViolation(parsed.data, `projectTools.${projectId}`) !== null) continue;
      domains["runtime-and-automation"].projectTools[projectId] = parsed.data;
      importedProjectTools += 1;
    }
    if (importedProjectTools > 0) {
      sources.push("modules/project-tools/config.json");
    }
  }

  // 3. Read-only import from MCP overrides (`allowWrite` -> Domain 3, non-sensitive custom `services` -> Domain 1)
  const mcpOverridesFile = path.join(resolvedDir, "account-gateway", "mcp", "overrides.json");
  if (fs.existsSync(mcpOverridesFile)) {
    try {
      const overrides = readMcpOverrides(resolvedDir);
      let importedOverrides = false;
      const allowWriteMap: Record<string, boolean> = {};
      for (const svc of overrides.services) {
        const svcId = svc.id.trim();
        if (!svcId) continue;
        if (typeof svc.allowWrite === "boolean") {
          allowWriteMap[svcId] = svc.allowWrite;
        }
        // Import non-sensitive custom MCP service declaration into Domain 1 (`entries-and-connections.mcpConnections`)
        const fieldOverride = overrides.fields[svcId];
        const enabled =
          typeof overrides.enabled[svcId] === "boolean"
            ? overrides.enabled[svcId]
            : typeof svc.enabled === "boolean"
              ? svc.enabled
              : true;
        const transport = fieldOverride?.transport ?? svc.transport;
        const rawUrl =
          typeof fieldOverride?.url === "string"
            ? fieldOverride.url.trim()
            : typeof svc.url === "string"
              ? svc.url.trim()
              : undefined;
        const rawDesc =
          typeof fieldOverride?.description === "string"
            ? fieldOverride.description.trim()
            : typeof svc.description === "string"
              ? svc.description.trim()
              : undefined;
        const safeUrl =
          rawUrl && rawUrl.length <= 512 && findPlaintextSecretViolation(rawUrl, `mcpConnections.${svcId}.url`) === null
            ? rawUrl
            : undefined;
        const safeDesc =
          rawDesc &&
          rawDesc.length <= 240 &&
          findPlaintextSecretViolation(rawDesc, `mcpConnections.${svcId}.description`) === null
            ? rawDesc
            : undefined;
        const parsedConn = SharedMcpConnectionConfigSchema.safeParse({
          id: svcId,
          enabled,
          transport,
          ...(safeUrl ? { url: safeUrl } : {}),
          ...(safeDesc ? { description: safeDesc } : {}),
        });
        if (parsedConn.success && findPlaintextSecretViolation(parsedConn.data, `mcpConnections.${svcId}`) === null) {
          domains["entries-and-connections"].mcpConnections[svcId] = parsedConn.data;
          importedOverrides = true;
        }
      }
      if (overrides.allowWrite) {
        for (const [svcId, allowed] of Object.entries(overrides.allowWrite)) {
          if (typeof allowed === "boolean" && svcId.trim()) {
            allowWriteMap[svcId.trim()] = allowed;
          }
        }
      }
      if (
        Object.keys(allowWriteMap).length > 0 &&
        findPlaintextSecretViolation(allowWriteMap, "permissions.allowWrite") === null
      ) {
        domains.permissions.allowWrite = {
          ...domains.permissions.allowWrite,
          ...allowWriteMap,
        };
        importedOverrides = true;
      }
      if (importedOverrides) {
        sources.push("account-gateway/mcp/overrides.json");
      }
    } catch (err) {
      console.warn("[unifiedConfigMigration] 读取 MCP overrides 失败，已跳过:", err);
    }
  }

  // 4. Preserve existing top-level global-rules.md if present (cleaning retired Poracode text)
  let globalRulesMd: string | undefined = undefined;
  try {
    const existingGlobalRules = readCommittedUnifiedConfig(resolvedDir).globalRulesMd;
    if (existingGlobalRules && findPlaintextSecretViolation(existingGlobalRules, "globalRulesMd") === null) {
      globalRulesMd = stripRetiredGlobalRuleBlocks(existingGlobalRules).cleaned;
      sources.push("modules/config/global-rules.md");
    }
  } catch (err) {
    console.warn("[unifiedConfigMigration] 读取现有 global-rules.md 失败，使用空字符串:", err);
  }

  if (opts.onlyIfLegacyPresent && sources.length === 0) {
    return { migrated: false, skippedReason: "no-legacy-sources" };
  }

  // Final defensive secret sanitization pass before commit
  domains = stripPlaintextSecretFields(domains, "domains");

  try {
    const committed = commitUnifiedConfig(resolvedDir, {
      machineId,
      primaryWriterMachineId,
      primaryWriterOnline: true,
      callerRole: "main",
      input: {
        baseRev: 0,
        domains,
        ...(globalRulesMd !== undefined ? { globalRulesMd } : {}),
        summary: "Wave 4 initial one-way migration from legacy config files",
      },
    });

    backfillMissingLocalSettings(resolvedDir, machineId);

    return {
      migrated: true,
      rev: committed.current.currentRev,
      sources,
    };
  } catch (err) {
    if (err instanceof UnifiedConfigError && err.code === "REVISION_CONFLICT") {
      backfillMissingLocalSettings(resolvedDir, machineId);
      return { migrated: false, alreadyInitialized: true };
    }
    throw err;
  }
}
