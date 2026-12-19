import { normalizeBrandId } from "../../../shared/brandCatalog";
import type { KernelSnapshot } from "../../../shared/protocol";

type Entries = KernelSnapshot["entries"];
const noDefaults: Record<string, string> = {};
const defaultsByEntries = new WeakMap<Entries, Record<string, string>>();

// Runtime updates replace the snapshot but retain entries. Keep the map passed
// to memoized rows stable until an entries update supplies a new array.
export function sidebarModelDefaults(entries: Entries) {
  if (!entries?.length) return noDefaults;
  const cached = defaultsByEntries.get(entries);
  if (cached) return cached;
  const defaultModelByEntry: Record<string, string> = {};
  for (const entry of entries) {
    const candidate = entry.defaultModelId?.trim() || entry.models?.[0]?.modelId?.trim();
    if (!candidate) continue;
    defaultModelByEntry[entry.id] = candidate;
    const canonical = normalizeBrandId(entry.id);
    if (canonical !== "unknown" && !defaultModelByEntry[canonical]) {
      defaultModelByEntry[canonical] = candidate;
    }
  }
  defaultsByEntries.set(entries, defaultModelByEntry);
  return defaultModelByEntry;
}
