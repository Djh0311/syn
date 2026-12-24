import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createModuleStorage, type SyncOnlyResult } from "../../infra/gateway/moduleStorage";
import { withGovernanceLock } from "../../infra/gateway/gavelGate";
import { CloudTaskRecord, type CloudProviderKind, type CloudTaskRecord as TaskRecord } from "../../shared/contracts/cloudCompute";

const ALIASES = "cloud-target-aliases.json";
const AliasMap = z.record(z.string(), z.string());
const aliasKey = (provider: CloudProviderKind, id: string) => provider + ":" + id.trim();

export function rememberTargetAliases(dataDir: string, provider: CloudProviderKind, canonical: string, aliases: string[]) {
  const storage = createModuleStorage(dataDir, "ops");
  withGovernanceLock(storage, ALIASES, () => {
    const index = storage.readJson(ALIASES, AliasMap) ?? {};
    const keys = [canonical, ...aliases].map(id => aliasKey(provider, id));
    if (keys.every(key => index[key] === canonical)) return;
    for (const key of keys) index[key] = canonical;
    storage.writeJson(ALIASES, index);
  });
}

export function resolveCanonicalTarget(dataDir: string, provider: CloudProviderKind, target: string): string {
  const index = createModuleStorage(dataDir, "ops").readJson(ALIASES, AliasMap) ?? {};
  return index[aliasKey(provider, target)] ?? target.trim();
}

function normalized(dataDir: string, rows: LedgerTask[]) {
  const index = createModuleStorage(dataDir, "ops").readJson(ALIASES, AliasMap) ?? {};
  return rows.map(row => ({ ...row, target: index[aliasKey(row.provider, row.target)] ?? row.target.trim() }));
}

export function markCloudTargetReclaimed(
  dataDir: string,
  provider: CloudProviderKind,
  target: string,
  taskId: string,
  reclaimNote: string,
  updatedAt: string,
): TaskRecord {
  const canonical = resolveCanonicalTarget(dataDir, provider, target);
  return locked(dataDir, (storage) => {
    const rows = normalized(dataDir, read(storage));
    let targetRow: TaskRecord | undefined;
    const next = rows.map((row) => {
      if (row.provider !== provider || row.target !== canonical) return row;
      if (holdsTarget(row)) {
        if (row.taskId === taskId) targetRow = row;
        return row;
      }
      if (row.taskId === taskId || !row.reclaimed) {
        const updated = LedgerRow.parse({ ...row, reclaimed: true, reclaimNote, updatedAt });
        if (row.taskId === taskId) targetRow = updated;
        return updated;
      }
      return row;
    });
    if (!targetRow) throw Object.assign(new Error("云任务不存在"), { statusCode: 404 });
    write(storage, next);
    return targetRow;
  });
}

const FILE = "cloud-compute-tasks.json";
// Persist the owner with the row so another kernel process also sees the
// dispatch. A dead owner must not block reconciliation after a crash.
const processToken = randomUUID();
export function dispatchOwner(executing: boolean) {
  return { pid: process.pid, processToken, executing };
}
const LedgerRow = CloudTaskRecord.extend({
  dispatch: z.object({ pid: z.number().int().positive(), processToken: z.string(), executing: z.boolean() }).optional(),
});
type LedgerTask = z.infer<typeof LedgerRow>;
const LedgerSchema = LedgerRow.array();

export function isDispatching(row: LedgerTask): boolean {
  if (!row.dispatch) return false;
  if (row.dispatch.pid === process.pid) return row.dispatch.processToken === processToken;
  try { process.kill(row.dispatch.pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function holdsTarget(row: LedgerTask) {
  return ACTIVE.has(row.status) || isDispatching(row);
}
const ACTIVE = new Set(["running", "uncertain"]);

function ledgerPath(dataDir: string): string {
  return path.join(dataDir, "modules", "ops", FILE);
}
function readSnapshot(dataDir: string): LedgerTask[] {
  const file = ledgerPath(dataDir);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw err;
  }
  const parsed = LedgerSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    throw Object.assign(new Error("云任务账本格式损坏：" + parsed.error.issues[0]?.message), { statusCode: 500 });
  }
  return normalized(dataDir, parsed.data);
}
function locked<T>(dataDir: string, fn: (storage: ReturnType<typeof createModuleStorage>) => SyncOnlyResult<T>): T {
  const storage = createModuleStorage(dataDir, "ops");
  return withGovernanceLock(storage, FILE, () => fn(storage));
}
function read(storage: ReturnType<typeof createModuleStorage>): LedgerTask[] {
  return storage.readJson(FILE, LedgerSchema) ?? [];
}
function write(storage: ReturnType<typeof createModuleStorage>, rows: LedgerTask[]): void {
  const active = rows.filter(holdsTarget);
  const recent = rows.filter((row) => !holdsTarget(row)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  storage.writeJson(FILE, [...active, ...recent.slice(0, Math.max(0, 500 - active.length))]);
}

export function listCloudTasks(dataDir: string, filter: Partial<Pick<TaskRecord, "projectId" | "threadId" | "provider" | "status">> = {}): TaskRecord[] {
  return readSnapshot(dataDir)
    .filter((row) => (!filter.projectId || row.projectId === filter.projectId) &&
      (!filter.threadId || row.threadId === filter.threadId) &&
      (!filter.provider || row.provider === filter.provider) && (!filter.status || row.status === filter.status))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
export function getCloudTask(dataDir: string, taskId: string): TaskRecord | undefined {
  return readSnapshot(dataDir).find((row) => row.taskId === taskId);
}
export function createCloudTask(dataDir: string, record: LedgerTask): TaskRecord {
  const [parsed] = normalized(dataDir, [LedgerRow.parse(record)]);
  return locked(dataDir, (storage) => {
    const rows = normalized(dataDir, read(storage));
    if (rows.some((row) => row.taskId === parsed.taskId)) throw Object.assign(new Error("云任务 ID 已存在"), { statusCode: 409 });
    write(storage, [...rows, parsed]);
    return parsed;
  });
}
export function updateCloudTask(dataDir: string, taskId: string, updater: (record: LedgerTask) => LedgerTask): TaskRecord {
  return locked(dataDir, (storage) => {
    const rows = normalized(dataDir, read(storage));
    const index = rows.findIndex((row) => row.taskId === taskId);
    if (index < 0) throw Object.assign(new Error("云任务不存在"), { statusCode: 404 });
    const updated = LedgerRow.parse(updater(rows[index]));
    rows[index] = updated;
    write(storage, rows);
    return updated;
  });
}
export function countActiveCloudTasksOnTarget(
  dataDir: string,
  provider: CloudProviderKind,
  target: string,
  excludeTaskId?: string,
  aliases: readonly string[] = [],
): number {
  const index = createModuleStorage(dataDir, "ops").readJson(ALIASES, AliasMap) ?? {};
  const targetSet = new Set([target, ...aliases].map(id => index[aliasKey(provider, id)] ?? id.trim()));
  return readSnapshot(dataDir).filter((row) => row.provider === provider && targetSet.has(row.target) &&
    row.taskId !== excludeTaskId && holdsTarget(row)).length;
}
export function countActiveCloudTasksByProvider(dataDir: string): Record<CloudProviderKind, number> {
  const counts: Record<CloudProviderKind, number> = { simular_box: 0, instabox: 0, g4_colab: 0 };
  for (const row of readSnapshot(dataDir)) if (ACTIVE.has(row.status)) counts[row.provider]++;
  return counts;
}
export function withCloudTargetLock<T>(
  dataDir: string,
  provider: CloudProviderKind,
  target: string,
  fn: () => SyncOnlyResult<T>,
): T {
  const digest = createHash("sha256").update(`${provider}\0${target}`).digest("hex").slice(0, 40);
  const storage = createModuleStorage(dataDir, "ops");
  return withGovernanceLock(storage, `cloud-target-${digest}.json`, fn);
}

// The governance lock is synchronous. Transfer ownership under it, keeping
// the process lease across awaits without blocking the Node event loop.
const Lease = z.object({ pid: z.number().int(), token: z.string() }).nullable();
export async function coordinateCloudTarget<T>(dataDir: string, provider: CloudProviderKind, target: string, action: () => Promise<T>) {
  if (provider === "g4_colab") return action();
  const canonical = resolveCanonicalTarget(dataDir, provider, target);
  const storage = createModuleStorage(dataDir, "ops");
  const file = "cloud-owner-" + createHash("sha256").update(aliasKey(provider, canonical)).digest("hex") + ".json";
  const token = randomUUID();
  const claim = () => withCloudTargetLock(dataDir, provider, canonical, () => {
    const owner = storage.readJson(file, Lease);
    if (owner) {
      try { process.kill(owner.pid, 0); return false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    storage.writeJson(file, { pid: process.pid, token });
    return true;
  });
  while (!claim()) await new Promise(resolve => setTimeout(resolve, 15));
  try {
    return await action();
  } finally {
    withCloudTargetLock(dataDir, provider, canonical, () => {
      if (storage.readJson(file, Lease)?.token === token) storage.writeJson(file, null);
    });
  }
}
