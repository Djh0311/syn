import { createHash } from "node:crypto";
import { basename, dirname, resolve } from "node:path";
import {
  getMcpTransportConflicts,
  mutateMcpRemoteSyncRecord,
  writeLocalMcpCatalogSnapshot,
} from "../infra/gateway/mcpRemoteSyncStore";
import { fail } from "../infra/gateway/storage";
import {
  validateSyncableRemoteMcpUrl,
  type GatewayMcpTransportConflict,
  type McpLocalCatalogItem,
} from "../shared/contracts/mcpRemoteSync";
import type { McpVault, McpVaultEntry } from "./mcpVault";

export interface HubEntryLike {
  info: {
    id: string;
    name: string;
    description?: string;
    transport: "http" | "sse" | "bridge" | "stdio" | "custom";
    enabled: boolean;
  };
  kind: "stdio" | "http" | "sse" | "bridge" | "custom";
  url?: string;
  command?: string[];
  inlineSource?: string;
  source: "disk" | "library" | "custom";
  legacyNoTarget?: boolean;
}

export function resolveMcpDataDir(opts?: { stateDir?: string; dataDir?: string }): string | undefined {
  if (opts?.dataDir) return resolve(opts.dataDir);
  if (!opts?.stateDir) return undefined;
  const resolved = resolve(opts.stateDir);
  return basename(resolved) === "account-gateway" ? dirname(resolved) : resolved;
}

export function vaultEntryHash(entry: McpVaultEntry | undefined): string {
  if (!entry) return "";
  return createHash("sha256").update(JSON.stringify(entry)).digest("hex");
}

export function syncHubLocalCatalog(
  dataDir: string | undefined,
  entries: Iterable<HubEntryLike>,
  vault: McpVault,
): void {
  if (!dataDir) return;
  const snapshot: McpLocalCatalogItem[] = [];
  for (const e of entries) {
    snapshot.push({
      id: e.info.id,
      source: e.source,
      transport: e.kind,
      ...(e.url ? { url: vault.redact(e.url, e.info.id) } : {}),
      name: vault.redact(e.info.name || e.info.id),
      ...(e.info.description !== undefined ? { description: vault.redact(e.info.description) } : {}),
      enabled: e.info.enabled,
    });
  }
  writeLocalMcpCatalogSnapshot(dataDir, snapshot);
}

export function readHubConflicts(dataDir: string | undefined): Record<string, GatewayMcpTransportConflict> {
  if (!dataDir) return {};
  return getMcpTransportConflicts(dataDir);
}

export function clearHubConflict(dataDir: string | undefined, serviceId: string): void {
  if (!dataDir) return;
  mutateMcpRemoteSyncRecord(dataDir, (current) => {
    if (!current.conflicts[serviceId]) return { value: undefined };
    const nextConflicts = { ...current.conflicts };
    delete nextConflicts[serviceId];
    return { next: { ...current, conflicts: nextConflicts }, value: undefined };
  });
}

export function resolveAlignRemoteTarget(
  dataDir: string | undefined,
  serviceId: string,
): { remoteTransport: "http" | "sse"; url: string; remoteEnabled: boolean } {
  if (!dataDir) fail("Missing MCP sync state directory", 500);
  const conflict = readHubConflicts(dataDir)[serviceId];
  if (!conflict) fail("No transport conflict for service", 404);
  const check = validateSyncableRemoteMcpUrl(conflict.remoteUrl);
  if (!check.ok) fail("Unsafe remote MCP URL", 400);
  return {
    remoteTransport: conflict.remoteTransport,
    url: check.url,
    remoteEnabled: conflict.remoteEnabled,
  };
}

export function entryConfigSignature(e: HubEntryLike): string {
  return JSON.stringify({
    enabled: e.info.enabled,
    kind: e.kind,
    url: e.url ?? null,
    command: e.command ?? null,
    inlineSource: e.inlineSource ?? null,
    legacyNoTarget: Boolean(e.legacyNoTarget),
  });
}
