import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  McpRemoteSyncMetaEntrySchema,
  McpRemoteSyncRecordSchema,
  type GatewayMcpTransportConflict,
  type McpLocalCatalogItem,
  type McpRemoteSyncMetaEntry,
  type McpRemoteSyncRecord,
} from "../../shared/contracts/mcpRemoteSync";
export { McpRemoteSyncMetaEntrySchema, type McpRemoteSyncMetaEntry };
import { createModuleStorage, withBoundedFileLock, type SyncOnlyResult } from "./moduleStorage";

export const MCP_OVERRIDES_SERVICE_SCHEMA = z
  .object({
    id: z.string().regex(/^[a-z\d][\w.-]{0,100}$/i),
    name: z.string().trim().max(120).optional(),
    description: z.string().trim().max(300).optional(),
    transport: z.enum(["stdio", "http", "sse"]),
    url: z.string().trim().max(2048).optional(),
    enabled: z.boolean().optional(),
    allowWrite: z.boolean().optional(),
  })
  .passthrough();
export type McpOverrideCustomService = z.infer<typeof MCP_OVERRIDES_SERVICE_SCHEMA>;

export const McpOverridesSchema = z.object({
  enabled: z.record(z.string(), z.boolean()).default({}),
  allowWrite: z.record(z.string(), z.boolean()).optional(),
  fields: z
    .record(
      z.string(),
      z.object({
        url: z.string().optional(),
        description: z.string().optional(),
        transport: z.enum(["http", "sse"]).optional(),
      }),
    )
    .default({}),
  services: z.array(McpOverridesServiceSchemaFallback()).default([]),
});

function McpOverridesServiceSchemaFallback() {
  return MCP_OVERRIDES_SERVICE_SCHEMA;
}

export type McpOverridesData = z.infer<typeof McpOverridesSchema>;

const MAX_SYNC_STATE_BYTES = 512 * 1024;

function mcpDirFor(dataDir: string, mcpDirOverride?: string): string {
  return mcpDirOverride ? path.resolve(mcpDirOverride) : path.join(path.resolve(dataDir), "account-gateway", "mcp");
}

function overridesPathFor(dataDir: string, mcpDirOverride?: string): string {
  return path.join(mcpDirFor(dataDir, mcpDirOverride), "overrides.json");
}

function overridesLockFor(dataDir: string, mcpDirOverride?: string): string {
  return path.join(mcpDirFor(dataDir, mcpDirOverride), "overrides.lock");
}

function writePrivateAtomicSync(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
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

export function readMcpOverridesUnlocked(dataDir: string, opts?: { mcpDir?: string }): McpOverridesData {
  const file = overridesPathFor(dataDir, opts?.mcpDir);
  if (!fs.existsSync(file)) return { enabled: {}, fields: {}, services: [] };
  try {
    const raw = fs.readFileSync(file, "utf8");
    if (!raw.trim()) return { enabled: {}, fields: {}, services: [] };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: McpOverridesData = { enabled: {}, fields: {}, services: [] };
    if (parsed.enabled && typeof parsed.enabled === "object") {
      for (const [k, v] of Object.entries(parsed.enabled as Record<string, unknown>)) {
        if (typeof v === "boolean") out.enabled[k] = v;
      }
    }
    if (parsed.allowWrite && typeof parsed.allowWrite === "object" && !Array.isArray(parsed.allowWrite)) {
      const allowWrite: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(parsed.allowWrite as Record<string, unknown>)) {
        if (typeof v === "boolean") allowWrite[k] = v;
      }
      if (Object.keys(allowWrite).length > 0) out.allowWrite = allowWrite;
    }
    if (parsed.fields && typeof parsed.fields === "object") {
      for (const [k, v] of Object.entries(parsed.fields as Record<string, unknown>)) {
        if (!v || typeof v !== "object") continue;
        const row = v as Record<string, unknown>;
        const entry: { url?: string; description?: string; transport?: "http" | "sse" } = {};
        if (typeof row.url === "string") entry.url = row.url;
        if (typeof row.description === "string") entry.description = row.description;
        if (row.transport === "http" || row.transport === "sse") entry.transport = row.transport;
        if (Object.keys(entry).length) out.fields[k] = entry;
      }
    }
    if (Array.isArray(parsed.services)) {
      for (const item of parsed.services) {
        const res = MCP_OVERRIDES_SERVICE_SCHEMA.safeParse(item);
        if (res.success) out.services.push(res.data);
      }
    }
    return out;
  } catch {
    return { enabled: {}, fields: {}, services: [] };
  }
}

export function readMcpOverrides(dataDir: string, opts?: { mcpDir?: string }): McpOverridesData {
  return withBoundedFileLock(overridesLockFor(dataDir, opts?.mcpDir), () => readMcpOverridesUnlocked(dataDir, opts));
}

export function mutateMcpOverrides<T>(
  dataDir: string,
  fn: (current: McpOverridesData) => { next?: McpOverridesData; value: SyncOnlyResult<T> },
  opts?: { mcpDir?: string },
): T {
  fs.mkdirSync(mcpDirFor(dataDir, opts?.mcpDir), { recursive: true, mode: 0o700 });
  return withBoundedFileLock(overridesLockFor(dataDir, opts?.mcpDir), () => {
    const cur = readMcpOverridesUnlocked(dataDir, opts);
    const { next, value } = fn(cur);
    if (next) {
      writePrivateAtomicSync(overridesPathFor(dataDir, opts?.mcpDir), JSON.stringify(next, null, 2));
    }
    return value;
  });
}

function emptySyncRecord(): McpRemoteSyncRecord {
  return { version: 1, localCatalog: [], conflicts: {}, remoteMeta: {} };
}

function pruneSyncRecord(record: McpRemoteSyncRecord): McpRemoteSyncRecord {
  const clone: McpRemoteSyncRecord = {
    version: 1,
    localCatalog: record.localCatalog.slice(0, 500),
    conflicts: { ...record.conflicts },
    remoteMeta: { ...record.remoteMeta },
    ...(record.updatedAt ? { updatedAt: record.updatedAt } : {}),
  };
  let serialized = JSON.stringify(clone);
  if (Buffer.byteLength(serialized, "utf8") <= MAX_SYNC_STATE_BYTES) return clone;
  const sortedMeta = Object.entries(clone.remoteMeta).sort(
    ([, a], [, b]) => Number(Boolean(b.deleted)) - Number(Boolean(a.deleted)) || Date.parse(a.updatedAt) - Date.parse(b.updatedAt),
  );
  for (const [id] of sortedMeta) {
    if (Buffer.byteLength(serialized, "utf8") <= MAX_SYNC_STATE_BYTES) break;
    delete clone.remoteMeta[id];
    serialized = JSON.stringify(clone);
  }
  return clone;
}

export function readMcpRemoteSyncRecord(dataDir: string): McpRemoteSyncRecord {
  const storage = createModuleStorage(dataDir, "mcp-sync");
  if (!fs.existsSync(storage.resolve("remote-sync.json"))) return emptySyncRecord();
  return withBoundedFileLock(storage.resolve("remote-sync.json.lock"), () => {
    try {
      return storage.readJson("remote-sync.json", McpRemoteSyncRecordSchema) ?? emptySyncRecord();
    } catch {
      return emptySyncRecord();
    }
  });
}

export function mutateMcpRemoteSyncRecord<T>(
  dataDir: string,
  fn: (current: McpRemoteSyncRecord) => { next?: McpRemoteSyncRecord; value: SyncOnlyResult<T> },
): T {
  const storage = createModuleStorage(dataDir, "mcp-sync");
  storage.ensure();
  return withBoundedFileLock(storage.resolve("remote-sync.json.lock"), () => {
    let current: McpRemoteSyncRecord;
    try {
      current = storage.readJson("remote-sync.json", McpRemoteSyncRecordSchema) ?? emptySyncRecord();
    } catch {
      current = emptySyncRecord();
    }
    const { next, value } = fn(current);
    if (next) {
      storage.writeJson("remote-sync.json", pruneSyncRecord({ ...next, updatedAt: new Date().toISOString() }));
    }
    return value;
  });
}

export function writeLocalMcpCatalogSnapshot(dataDir: string, items: readonly McpLocalCatalogItem[]): void {
  mutateMcpRemoteSyncRecord(dataDir, (current) => ({
    next: { ...current, localCatalog: [...items] },
    value: undefined,
  }));
}

export function getMcpTransportConflicts(dataDir: string): Record<string, GatewayMcpTransportConflict> {
  return readMcpRemoteSyncRecord(dataDir).conflicts;
}

export function recordExplicitMcpServiceDeletion(
  dataDir: string,
  serviceId: string,
  opts?: { nowIso?: string },
): void {
  const normId = serviceId.trim();
  if (!normId) return;
  mutateMcpRemoteSyncRecord(dataDir, (current) => {
    const prev = current.remoteMeta[normId];
    const preferredMs =
      opts?.nowIso && Number.isFinite(Date.parse(opts.nowIso)) ? Date.parse(opts.nowIso) : Date.now();
    const prevMs = prev?.updatedAt ? Date.parse(prev.updatedAt) : NaN;
    const nextIso = new Date(Number.isFinite(prevMs) && preferredMs <= prevMs ? prevMs + 1 : preferredMs).toISOString();
    return {
      next: {
        ...current,
        remoteMeta: {
          ...current.remoteMeta,
          [normId]: { updatedAt: nextIso, deleted: true, explicit: true },
        },
      },
      value: undefined,
    };
  });
}
