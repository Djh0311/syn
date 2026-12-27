import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OpsMachineIds, type MachineDescriptor, type ReleaseFeedSettings } from "../shared/protocol";
import { redactSecrets } from "../shared/redaction";
import { isUnifiedConfigInitialized, readCommittedUnifiedConfig } from "../infra/config/unifiedConfigStore";
import {
  defaultDataDir,
  isReadOnlyMachine,
  loadKernelNodes,
  loadRuntimeSettings,
  saveJson,
  type RuntimeSettings,
} from "./config";

export interface UserEnvRemoteMachine {
  id: string;
  name?: string;
  host?: string;
  fallbackHost?: string;
  aliases?: string[];
  note?: string;
}

export interface UserEnvBackupGroup {
  id: string;
  label: string;
  hosts: string[];
  mode: "restic" | "git" | "excluded";
  requiredTags?: string[];
  requireAllHosts?: boolean;
  detail: string;
}

export interface UserEnvRemoteServices {
  g4?: { machine?: string; healthUrl?: string };
  clipHub?: { machine?: string; service?: string; spoolDir?: string };
  intelRadar?: { machine?: string; dir?: string; service?: string; timers?: string[] };
}

export interface ResolvedUserEnvConfig {
  releaseFeed: ReleaseFeedSettings;
  morningDecisionHeading?: string;
  renewalSeedFile?: string;
  ops: {
    sshFallbackHosts: Record<string, string>;
    remoteMachines: UserEnvRemoteMachine[];
    remoteServices: UserEnvRemoteServices;
    backup: {
      host?: string;
      localLogPath?: string;
      expectedGroups?: UserEnvBackupGroup[];
    };
    protectedServices: string[];
    protectedPaths: string[];
    businessContainerPatterns: string[];
    toolboxExtraScripts: string[];
  };
}

function nonEmpty(value?: string): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** Resolve user environment configuration from env overrides, unified config layer, and `<dataDir>/settings.json` without side effects. */
export function resolveUserEnvConfig(dataDir: string = defaultDataDir()): ResolvedUserEnvConfig {
  const settings = loadRuntimeSettings(dataDir);
  let unifiedReleaseFeed: ReleaseFeedSettings | undefined;
  let unifiedMorningDecisionHeading: string | undefined;
  if (isUnifiedConfigInitialized(dataDir)) {
    try {
      const committed = readCommittedUnifiedConfig(dataDir);
      unifiedReleaseFeed = committed.domains["entries-and-connections"].releaseFeed;
      unifiedMorningDecisionHeading = committed.domains["roles-and-preferences"].preferences.morningDecisionHeading;
    } catch (err) {
      console.warn("[userEnvConfig] 读取统一配置失败，回退 settings.json:", err);
    }
  }
  const ops = settings.ops ?? {};
  const kbPrimary = settings.kbPrimary;

  const sshFallbackHosts: Record<string, string> = { ...(ops.sshFallbackHosts ?? {}) };
  for (const m of ops.remoteMachines ?? []) {
    if (m.host && m.fallbackHost && !sshFallbackHosts[m.host]) {
      sshFallbackHosts[m.host] = m.fallbackHost;
    }
    if (m.id && m.fallbackHost && !sshFallbackHosts[m.id]) {
      sshFallbackHosts[m.id] = m.fallbackHost;
    }
  }
  if (kbPrimary?.host && kbPrimary.fallbackHost && !sshFallbackHosts[kbPrimary.host]) {
    sshFallbackHosts[kbPrimary.host] = kbPrimary.fallbackHost;
  }

  const releaseHost =
    nonEmpty(process.env.SYN_RELEASE_FEED_HOST) ??
    nonEmpty(unifiedReleaseFeed?.host) ??
    nonEmpty(settings.releaseFeed?.host) ??
    nonEmpty(kbPrimary?.host);
  const releaseFallback =
    nonEmpty(process.env.SYN_RELEASE_FEED_FALLBACK_HOST) ??
    nonEmpty(unifiedReleaseFeed?.fallbackHost) ??
    nonEmpty(settings.releaseFeed?.fallbackHost) ??
    (releaseHost && kbPrimary?.host === releaseHost ? nonEmpty(kbPrimary.fallbackHost) : undefined) ??
    (releaseHost ? sshFallbackHosts[releaseHost] : undefined);

  const g4EnvUrl = nonEmpty(process.env.SYN_G4_GATEWAY_URL);
  const remoteServices: UserEnvRemoteServices = {
    ...(ops.remoteServices ?? {}),
    ...(g4EnvUrl
      ? { g4: { ...(ops.remoteServices?.g4 ?? {}), healthUrl: g4EnvUrl } }
      : {}),
  };

  return {
    releaseFeed: {
      ...(releaseHost ? { host: releaseHost } : {}),
      ...(releaseFallback ? { fallbackHost: releaseFallback } : {}),
      remoteDir:
        nonEmpty(process.env.SYN_RELEASE_FEED_REMOTE_DIR) ??
        nonEmpty(unifiedReleaseFeed?.remoteDir) ??
        nonEmpty(settings.releaseFeed?.remoteDir) ??
        "/data/syn-releases",
      localFeedDir:
        nonEmpty(process.env.SYN_RELEASE_FEED_DIR) ??
        nonEmpty(unifiedReleaseFeed?.localFeedDir) ??
        nonEmpty(settings.releaseFeed?.localFeedDir),
    },
    morningDecisionHeading:
      nonEmpty(process.env.SYN_MORNING_DECISION_HEADING) ??
      nonEmpty(unifiedMorningDecisionHeading) ??
      nonEmpty(settings.morningDecisionHeading),
    renewalSeedFile:
      nonEmpty(process.env.SYN_RENEWAL_SEED_FILE) ??
      nonEmpty(settings.renewalSeedFile),
    ops: {
      sshFallbackHosts,
      remoteMachines: [...(ops.remoteMachines ?? [])],
      remoteServices,
      backup: {
        ...(nonEmpty(ops.backup?.host) ? { host: nonEmpty(ops.backup?.host) } : {}),
        ...(nonEmpty(ops.backup?.localLogPath ?? ops.backupLogPath)
          ? { localLogPath: nonEmpty(ops.backup?.localLogPath ?? ops.backupLogPath) }
          : {}),
        ...(ops.backup?.expectedGroups ? { expectedGroups: [...ops.backup.expectedGroups] } : {}),
      },
      protectedServices: [...(ops.protectedServices ?? [])],
      protectedPaths: [...(ops.protectedPaths ?? [])],
      businessContainerPatterns: [...(ops.businessContainerPatterns ?? [])],
      toolboxExtraScripts: [...(ops.toolboxExtraScripts ?? [])],
    },
  };
}

/** Collect all allowed ops/SSH host identifiers from local defaults and user environment config. */
export function collectAllowedOpsHosts(dataDir: string = defaultDataDir()): Set<string> {
  const settings = loadRuntimeSettings(dataDir);
  const env = resolveUserEnvConfig(dataDir);
  const allowed = new Set<string>(OpsMachineIds);
  for (const target of settings.ops?.scanTargets ?? []) allowed.add(target);
  for (const [primary, fallback] of Object.entries(env.ops.sshFallbackHosts)) {
    if (primary) allowed.add(primary);
    if (fallback) allowed.add(fallback);
  }
  for (const m of env.ops.remoteMachines) {
    if (m.id) allowed.add(m.id);
    if (m.host) allowed.add(m.host);
    if (m.fallbackHost) allowed.add(m.fallbackHost);
  }
  if (settings.kbPrimary?.host) allowed.add(settings.kbPrimary.host);
  if (settings.kbPrimary?.fallbackHost) allowed.add(settings.kbPrimary.fallbackHost);
  if (env.releaseFeed.host) allowed.add(env.releaseFeed.host);
  if (env.releaseFeed.fallbackHost) allowed.add(env.releaseFeed.fallbackHost);
  if (env.ops.backup.host) allowed.add(env.ops.backup.host);
  if (env.ops.remoteServices.g4?.machine) allowed.add(env.ops.remoteServices.g4.machine);
  if (env.ops.remoteServices.clipHub?.machine) allowed.add(env.ops.remoteServices.clipHub.machine);
  if (env.ops.remoteServices.intelRadar?.machine) allowed.add(env.ops.remoteServices.intelRadar.machine);
  return allowed;
}

/** Reserved IDs are local only on their own platform. They do not configure SSH targets. */
export function localOpsMachineIds(kind: MachineDescriptor["osKind"]): string[] {
  switch (kind) {
    case "wsl": return ["win-wsl", "windows-tasks"];
    case "win": return ["windows-tasks"];
    case "mac": return ["mac"];
    default: return [];
  }
}

export function collectDefaultScanTargets(dataDir: string, kind: MachineDescriptor["osKind"]): string[] {
  const env = resolveUserEnvConfig(dataDir);
  return [
    ...new Set([
      ...localOpsMachineIds(kind),
      ...env.ops.remoteMachines.filter((m) => Boolean(m.host?.trim())).map((m) => m.host!.trim()),
    ]),
  ];
}

/** Resolve default local backup log path if explicitly configured or present at `~/backup.log`. */
export function resolveDefaultBackupLogPath(explicit?: string, dataDir?: string): string | undefined {
  if (explicit?.trim()) return explicit.trim();
  const configured = dataDir ? resolveUserEnvConfig(dataDir).ops.backup.localLogPath : undefined;
  if (configured) return configured;
  const candidate = path.join(os.homedir(), "backup.log");
  return fs.existsSync(candidate) ? candidate : undefined;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

/**
 * Losslessly migrate existing `0.3.5` `settings.json` / `nodes.json` into explicit externalized fields.
 * Never writes anything on a brand-new `dataDir` without `settings.json` and preserves all existing keys.
 */
export function ensureUserEnvMigrated(dataDir: string = defaultDataDir()): {
  migrated: boolean;
  settings: RuntimeSettings;
  env: ResolvedUserEnvConfig;
} {
  const resolvedDir = path.resolve(dataDir);
  const settingsPath = path.join(resolvedDir, "settings.json");
  if (!fs.existsSync(settingsPath)) {
    return { migrated: false, settings: {}, env: resolveUserEnvConfig(resolvedDir) };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  } catch {
    return { migrated: false, settings: loadRuntimeSettings(resolvedDir), env: resolveUserEnvConfig(resolvedDir) };
  }
  if (!isPlainObject(raw)) {
    return { migrated: false, settings: loadRuntimeSettings(resolvedDir), env: resolveUserEnvConfig(resolvedDir) };
  }

  const next: Record<string, unknown> = { ...raw };
  const parsedSettings = loadRuntimeSettings(resolvedDir);
  let changed = false;

  if (parsedSettings.kbPrimary?.host) {
    const primaryHost = parsedSettings.kbPrimary.host;
    const primaryFallback = nonEmpty(parsedSettings.kbPrimary.fallbackHost);

    if (!isPlainObject(next.releaseFeed)) {
      next.releaseFeed = {
        host: primaryHost,
        ...(primaryFallback ? { fallbackHost: primaryFallback } : {}),
      };
      changed = true;
    }

    if (primaryFallback) {
      const nextOps = isPlainObject(next.ops) ? { ...next.ops } : {};
      const nextFallbacks = isPlainObject(nextOps.sshFallbackHosts) ? { ...nextOps.sshFallbackHosts } : {};
      if (!(primaryHost in nextFallbacks)) {
        nextFallbacks[primaryHost] = primaryFallback;
        nextOps.sshFallbackHosts = nextFallbacks;
        next.ops = nextOps;
        changed = true;
      }
    }
  }

  const nodesPath = path.join(resolvedDir, "nodes.json");
  const legacyNodesPath = path.join(resolvedDir, "desktop-nodes.json");
  if (fs.existsSync(nodesPath) || fs.existsSync(legacyNodesPath)) {
    try {
      const nodes = loadKernelNodes(resolvedDir, true);
      const remoteNodes = nodes.filter((n) => !n.isLocal);
      if (remoteNodes.length > 0) {
        const nextOps = isPlainObject(next.ops) ? { ...next.ops } : {};
        if (!Array.isArray(nextOps.remoteMachines)) {
          nextOps.remoteMachines = remoteNodes.map((n) => ({
            id: n.nodeId,
            ...(n.label ? { name: n.label } : {}),
          }));
          next.ops = nextOps;
          changed = true;
        }
      }
    } catch (err) {
      console.warn(
        "[userEnvConfig] failed to read nodes.json during migration:",
        redactSecrets(err instanceof Error ? err.message : String(err)),
      );
    }
  }

  if (
    !parsedSettings.machineRole &&
    !nonEmpty(parsedSettings.renewalSyncNode) &&
    !("machineRole" in next) &&
    !("renewalSyncNode" in next)
  ) {
    const machinePath = path.join(resolvedDir, "machine.json");
    let machineInfo: Record<string, unknown> | undefined;
    if (fs.existsSync(machinePath)) {
      try {
        const parsedMachine = JSON.parse(fs.readFileSync(machinePath, "utf8"));
        if (isPlainObject(parsedMachine)) machineInfo = parsedMachine;
      } catch (err) {
        console.warn(
          "[userEnvConfig] failed to read machine.json during migration:",
          redactSecrets(err instanceof Error ? err.message : String(err)),
        );
      }
    }
    const hasRemotePrimary = Boolean(parsedSettings.kbPrimary?.host);
    const isKbReadOnly = parsedSettings.kbWriteMode === "read-only" || parsedSettings.readOnlyMode === true;
    const isLegacyWslPrimary =
      machineInfo?.osKind === "wsl" && !isKbReadOnly && machineInfo?.readOnlyMode !== true;
    if ((hasRemotePrimary || isKbReadOnly) && !isLegacyWslPrimary) {
      next.machineRole = "secondary";
      changed = true;
    }
  }

  if (changed && !isReadOnlyMachine(resolvedDir)) {
    try {
      saveJson(settingsPath, next);
    } catch (err) {
      changed = false;
      console.warn(
        "[userEnvConfig] failed to save migrated settings.json:",
        redactSecrets(err instanceof Error ? err.message : String(err)),
      );
    }
  }

  return {
    migrated: changed,
    settings: loadRuntimeSettings(resolvedDir),
    env: resolveUserEnvConfig(resolvedDir),
  };
}
