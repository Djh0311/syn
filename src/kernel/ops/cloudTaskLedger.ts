import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createModuleStorage, type SyncOnlyResult } from "../../infra/gateway/moduleStorage";
import { withGovernanceLock } from "../../infra/gateway/gavelGate";
import { CloudTaskRecord, type CloudProviderKind, type CloudTaskRecord as TaskRecord } from "../../shared/contracts/cloudCompute";

const FILE = "cloud-compute-tasks.json";
const LedgerSchema = CloudTaskRecord.array();
const ACTIVE = new Set(["running", "uncertain"]);

function ledgerPath(dataDir: string): string {
  return path.join(dataDir, "modules", "ops", FILE);
}
function readSnapshot(dataDir: string): TaskRecord[] {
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
  return parsed.data;
}
function locked<T>(dataDir: string, fn: (storage: ReturnType<typeof createModuleStorage>) => SyncOnlyResult<T>): T {
  const storage = createModuleStorage(dataDir, "ops");
  return withGovernanceLock(storage, FILE, () => fn(storage));
}
function read(storage: ReturnType<typeof createModuleStorage>): TaskRecord[] {
  return storage.readJson(FILE, LedgerSchema) ?? [];
}
function write(storage: ReturnType<typeof createModuleStorage>, rows: TaskRecord[]): void {
  const active = rows.filter((row) => ACTIVE.has(row.status));
  const recent = rows.filter((row) => !ACTIVE.has(row.status)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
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
export function createCloudTask(dataDir: string, record: TaskRecord): TaskRecord {
  const parsed = CloudTaskRecord.parse(record);
  return locked(dataDir, (storage) => {
    const rows = read(storage);
    if (rows.some((row) => row.taskId === parsed.taskId)) throw Object.assign(new Error("云任务 ID 已存在"), { statusCode: 409 });
    write(storage, [...rows, parsed]);
    return parsed;
  });
}
export function updateCloudTask(dataDir: string, taskId: string, updater: (record: TaskRecord) => TaskRecord): TaskRecord {
  return locked(dataDir, (storage) => {
    const rows = read(storage);
    const index = rows.findIndex((row) => row.taskId === taskId);
    if (index < 0) throw Object.assign(new Error("云任务不存在"), { statusCode: 404 });
    const updated = CloudTaskRecord.parse(updater(rows[index]));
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
  const targetSet = new Set([target, ...aliases]);
  return readSnapshot(dataDir).filter((row) => row.provider === provider && targetSet.has(row.target) &&
    row.taskId !== excludeTaskId && ACTIVE.has(row.status)).length;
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
