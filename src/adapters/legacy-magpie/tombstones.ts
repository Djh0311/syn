import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  createModuleStorage,
  withBoundedFileLock,
  withModuleFileLock,
  type SyncLockCallback,
} from "../../infra/gateway/moduleStorage";
import { normalizeBrandId } from "../../shared/brandCatalog";
import type { TombstoneMap } from "../../shared/contracts/domains";

export type TombstoneTarget =
  | string
  | {
      dataDir?: string;
      stateDir?: string;
      selectorOverridesFile?: string;
    };

export function resolveSelectorOverridesPath(target: TombstoneTarget): string {
  if (typeof target === "string") {
    const abs = path.resolve(target);
    return abs.endsWith(".json")
      ? abs
      : path.join(abs, "modules", "account-gateway", "selector-overrides.json");
  }
  if (target.selectorOverridesFile?.trim()) {
    return path.resolve(target.selectorOverridesFile);
  }
  if (target.dataDir?.trim()) {
    return path.join(path.resolve(target.dataDir), "modules", "account-gateway", "selector-overrides.json");
  }
  if (target.stateDir?.trim()) {
    const absState = path.resolve(target.stateDir);
    return path.basename(absState) === "account-gateway"
      ? path.join(path.dirname(absState), "modules", "account-gateway", "selector-overrides.json")
      : path.join(absState, "selector-overrides.json");
  }
  throw new Error("Tombstone target requires dataDir, stateDir, or selectorOverridesFile");
}

function resolveDataDirForModuleSelector(filePath: string): string | null {
  const absPath = path.resolve(filePath);
  if (
    path.basename(absPath) === "selector-overrides.json" &&
    path.basename(path.dirname(absPath)) === "account-gateway" &&
    path.basename(path.dirname(path.dirname(absPath))) === "modules"
  ) {
    return path.dirname(path.dirname(path.dirname(absPath)));
  }
  return null;
}

function normalizeProviderKey(provider: string): string {
  const brand = normalizeBrandId(provider);
  return brand === "agy" ? "antigravity" : brand;
}

function normalizeTombstoneMap(raw: unknown): TombstoneMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: TombstoneMap = {};
  for (const [provider, list] of Object.entries(raw)) {
    if (!Array.isArray(list)) continue;
    const key = normalizeProviderKey(provider);
    if (!key || key === "unknown") continue;
    const target = (out[key] ??= []);
    const seen = new Set(target.map((id) => id.toLowerCase()));
    for (const item of list) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        target.push(trimmed);
      }
    }
    if (target.length === 0) delete out[key];
  }
  return out;
}

function readSelectorDocument(filePath: string): Record<string, unknown> {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) {
    return { order: {}, excluded: {}, updatedAt: "" };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing to read non-regular selector-overrides file: ${filePath}`);
  }
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid selector-overrides JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

function atomicWriteJson(filePath: string, data: Record<string, unknown>): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existing = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(`Refusing to overwrite non-regular selector-overrides file: ${filePath}`);
  }
  const tmp = path.join(dir, `.selector-overrides-tombstones-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    try {
      const fd = fs.openSync(tmp, "r");
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch { /* best-effort fsync */ }
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function syncLatestSelectorBackup(filePath: string, doc: Record<string, unknown>): void {
  const dataDir = resolveDataDirForModuleSelector(filePath);
  if (!dataDir) return;
  const backupFile = path.join(dataDir, "gateway", "backups", "latest-selector.json");
  try {
    atomicWriteJson(backupFile, doc);
  } catch {
    /* Primary selector-overrides.json is already atomically committed on disk. */
  }
}

const fileQueues = new Map<string, Promise<unknown>>();

function withTombstoneLockSync<T>(filePath: string, fn: SyncLockCallback<T>): T {
  const absPath = path.resolve(filePath);
  const dataDir = resolveDataDirForModuleSelector(absPath);
  if (dataDir) {
    return withModuleFileLock(createModuleStorage(dataDir, "account-gateway"), "selector-overrides.json", fn);
  }
  return withBoundedFileLock(`${absPath}.lock`, fn);
}

export function readTombstones(target: TombstoneTarget): TombstoneMap {
  const filePath = resolveSelectorOverridesPath(target);
  if (!fs.existsSync(filePath)) return {};
  const doc = readSelectorDocument(filePath);
  return normalizeTombstoneMap(doc.tombstones);
}

export function writeTombstones(target: TombstoneTarget, tombstones: TombstoneMap): TombstoneMap {
  const filePath = resolveSelectorOverridesPath(target);
  const normalized = normalizeTombstoneMap(tombstones);
  return withTombstoneLockSync(filePath, () => {
    const doc = readSelectorDocument(filePath);
    const prevTs = typeof doc.updatedAt === "string" ? Date.parse(doc.updatedAt) || 0 : 0;
    const nextDoc: Record<string, unknown> = {
      order: doc.order && typeof doc.order === "object" ? doc.order : {},
      excluded: doc.excluded && typeof doc.excluded === "object" ? doc.excluded : {},
      ...doc,
      tombstones: normalized,
      updatedAt: new Date(Math.max(Date.now(), prevTs + 1)).toISOString(),
    };
    atomicWriteJson(filePath, nextDoc);
    syncLatestSelectorBackup(filePath, nextDoc);
    return normalized;
  });
}

export function addTombstone(target: TombstoneTarget, provider: string, accountId: string): TombstoneMap {
  const trimmedId = accountId.trim();
  if (!trimmedId) return readTombstones(target);
  const key = normalizeProviderKey(provider);
  const filePath = resolveSelectorOverridesPath(target);
  return withTombstoneLockSync(filePath, () => {
    const doc = readSelectorDocument(filePath);
    const map = normalizeTombstoneMap(doc.tombstones);
    const list = (map[key] ??= []);
    if (!list.some((id) => id.toLowerCase() === trimmedId.toLowerCase())) {
      list.push(trimmedId);
    }
    const prevTs = typeof doc.updatedAt === "string" ? Date.parse(doc.updatedAt) || 0 : 0;
    const nextDoc: Record<string, unknown> = {
      order: doc.order && typeof doc.order === "object" ? doc.order : {},
      excluded: doc.excluded && typeof doc.excluded === "object" ? doc.excluded : {},
      ...doc,
      tombstones: map,
      updatedAt: new Date(Math.max(Date.now(), prevTs + 1)).toISOString(),
    };
    atomicWriteJson(filePath, nextDoc);
    syncLatestSelectorBackup(filePath, nextDoc);
    return map;
  });
}

export function removeTombstone(target: TombstoneTarget, provider: string, accountId: string): TombstoneMap {
  const trimmedId = accountId.trim().toLowerCase();
  if (!trimmedId) return readTombstones(target);
  const key = normalizeProviderKey(provider);
  const filePath = resolveSelectorOverridesPath(target);
  return withTombstoneLockSync(filePath, () => {
    if (!fs.existsSync(filePath)) return {};
    const doc = readSelectorDocument(filePath);
    const map = normalizeTombstoneMap(doc.tombstones);
    const existing = map[key];
    if (!existing?.length) return map;
    const filtered = existing.filter((id) => id.toLowerCase() !== trimmedId);
    if (filtered.length === existing.length) return map;
    if (filtered.length > 0) map[key] = filtered;
    else delete map[key];
    const prevTs = typeof doc.updatedAt === "string" ? Date.parse(doc.updatedAt) || 0 : 0;
    const nextDoc: Record<string, unknown> = {
      order: doc.order && typeof doc.order === "object" ? doc.order : {},
      excluded: doc.excluded && typeof doc.excluded === "object" ? doc.excluded : {},
      ...doc,
      tombstones: map,
      updatedAt: new Date(Math.max(Date.now(), prevTs + 1)).toISOString(),
    };
    atomicWriteJson(filePath, nextDoc);
    syncLatestSelectorBackup(filePath, nextDoc);
    return map;
  });
}

export function hasTombstone(tombstones: TombstoneMap, provider: string, accountId: string): boolean {
  const key = normalizeProviderKey(provider);
  const lower = accountId.trim().toLowerCase();
  if (!lower) return false;
  const candidates = key === "antigravity" ? ["antigravity", "agy"] : [key];
  return candidates.some((candidate) =>
    (tombstones[candidate] ?? []).some((entry) => entry.toLowerCase() === lower),
  );
}

export function filterTombstoned<T>(
  tombstones: TombstoneMap,
  items: readonly T[],
  getIdentity: (item: T) => { provider: string; accountId: string; storage?: string },
  options?: { onlyStorage?: string },
): T[] {
  return items.filter((item) => {
    const id = getIdentity(item);
    if (options?.onlyStorage && id.storage !== options.onlyStorage) return true;
    return !hasTombstone(tombstones, id.provider, id.accountId);
  });
}

export async function serializeTombstoneUpdate<T>(
  target: TombstoneTarget,
  fn: () => Promise<T> | T,
): Promise<T> {
  const key = resolveSelectorOverridesPath(target);
  const task = (fileQueues.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  fileQueues.set(key, task);
  try {
    return await task;
  } finally {
    if (fileQueues.get(key) === task) fileQueues.delete(key);
  }
}
