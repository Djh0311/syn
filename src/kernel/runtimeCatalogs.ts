import { createHash } from "node:crypto";
import { ThreadRuntimeInfo } from "../shared/protocol";

type Runtime = ThreadRuntimeInfo;
type Raw = { threads: Record<string, unknown>; [key: string]: unknown };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const catalogSchema = ThreadRuntimeInfo.pick({ availableCommands: true, configOptions: true, mode: true });

export function isActiveThreadRuntime(r: Runtime) {
  return !!(r.runStartedAt || r.streamingOutput || r.backgroundWaiting || r.backgroundWait?.waiting);
}

function hasCatalog(r: Runtime) {
  return !!(r.availableCommands || r.configOptions || r.mode?.availableModes);
}

export function compactThreadRuntime(r: Runtime): Runtime {
  if (!hasCatalog(r)) return r;
  const { availableCommands, configOptions, ...summary } = r;
  if (r.mode) {
    const { availableModes, ...mode } = r.mode;
    summary.mode = mode;
  }
  return summary;
}

export function needsCatalogMigration(raw: Raw) {
  return Object.values(raw.threads).some(row => {
    if (!record(row) || !record(row.runtime)) return false;
    const runtime = row.runtime as Runtime;
    return hasCatalog(runtime) && !isActiveThreadRuntime(runtime);
  });
}

// Intern only the large lists. The reference and its payload are committed
// together by the existing atomic preferences writer, never in a second file.
export function packCatalogs(raw: Raw, changedId?: string) {
  const entries = record(raw.runtimeCatalogs) ? raw.runtimeCatalogs : {};
  const refs = record(raw.catalogByThread) ? raw.catalogByThread : {};
  if (changedId) delete refs[changedId];
  for (const [id, row] of Object.entries(raw.threads)) {
    if (!record(row) || !record(row.runtime)) continue;
    const r = row.runtime as Runtime;
    if (!hasCatalog(r) || isActiveThreadRuntime(r) || !ThreadRuntimeInfo.safeParse(r).success) continue;
    const catalog = {
      availableCommands: r.availableCommands, configOptions: r.configOptions,
      ...(r.mode?.availableModes && { mode: { availableModes: r.mode.availableModes } }),
    };
    const key = createHash("sha256").update(JSON.stringify(catalog)).digest("hex");
    entries[key] = catalog;
    refs[id] = key;
    row.runtime = compactThreadRuntime(r);
  }
  for (const id of Object.keys(refs)) if (!Object.hasOwn(raw.threads, id)) delete refs[id];
  const used = new Set(Object.values(refs));
  for (const key of Object.keys(entries)) if (!used.has(key)) delete entries[key];
  if (used.size) {
    raw.runtimeCatalogs = entries;
    raw.catalogByThread = refs;
  } else {
    delete raw.runtimeCatalogs;
    delete raw.catalogByThread;
  }
}

// Keep one shared copy in the read cache. Mutations expand just the affected
// row before cloning so a permission edit never clones every command menu.
export function restoreCatalogs(raw: Raw, threads: Record<string, { runtime?: Runtime }>, only?: string) {
  const entries = raw.runtimeCatalogs, refs = raw.catalogByThread;
  if (!record(entries) || !record(refs)) return;
  const cache = new Map<string, Runtime>();
  for (const id of only ? [only] : Object.keys(refs)) {
    const key = refs[id], row = threads[id];
    if (!row?.runtime || hasCatalog(row.runtime) || typeof key !== "string" || !Object.hasOwn(entries,key)) continue;
    let catalog = cache.get(key);
    if (!catalog) {
      const parsed = catalogSchema.safeParse(entries[key]);
      if (!parsed.success) continue;
      catalog = parsed.data;
      cache.set(key, catalog);
    }
    const { mode, ...lists } = catalog;
    Object.assign(row.runtime, lists);
    if (mode?.availableModes) row.runtime.mode = { ...row.runtime.mode, availableModes: mode.availableModes };
  }
}
