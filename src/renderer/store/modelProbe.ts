import { refreshModels } from "./workbenchStore";
import { registerEntriesInvalidationHandler } from "./chatSessionStore";

// Share the automatic probe between the composer and the handoff dialog.
// Evict rejected promises immediately so transient failures never lock out future probes (F-077).
const probedEntries = new Map<string, ReturnType<typeof refreshModels>>();

export function probeEntryModels(nodeId: string, entryId: string, retry = false) {
  const key = JSON.stringify([nodeId, entryId]);
  const existing = probedEntries.get(key);
  if (existing && !retry) return existing;
  let raw: ReturnType<typeof refreshModels>;
  try {
    raw = Promise.resolve(refreshModels(nodeId, entryId));
  } catch (error) {
    return Promise.reject(error);
  }
  const probe = raw.catch((error) => {
    if (probedEntries.get(key) === probe) {
      probedEntries.delete(key);
    }
    throw error;
  });
  probedEntries.set(key, probe);
  return probe;
}

export function invalidateProbedEntries(nodeId: string, entryIds?: readonly string[]): void {
  if (entryIds?.length) {
    for (const entryId of entryIds) {
      probedEntries.delete(JSON.stringify([nodeId, entryId]));
    }
    return;
  }
  const prefix = JSON.stringify([nodeId, ""]).slice(0, -2);
  for (const key of [...probedEntries.keys()]) {
    if (key.startsWith(prefix)) probedEntries.delete(key);
  }
}

export function clearProbedEntryCacheForTest(): void {
  probedEntries.clear();
}

registerEntriesInvalidationHandler((nodeId, entryIds) => invalidateProbedEntries(nodeId, entryIds));
