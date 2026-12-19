import { useEffect, useSyncExternalStore } from "react";
import { z } from "zod";
import { getNodeApiClient } from "./apiClient";

export const metaSchema = z.record(z.string(), z.object({
  pinned: z.boolean().optional(), unread: z.boolean().optional(),
  snoozeUntil: z.number().nullable().optional(), snoozeFiredAt: z.number().nullable().optional(),
  kanbanColumn: z.enum(["todo", "doing", "review", "done"]).nullable().optional(),
}));
export type UiMeta = z.infer<typeof metaSchema>;
export type KanbanColumn = NonNullable<UiMeta[string]["kanbanColumn"]>;
let cache: Record<string, UiMeta> = {};
const listeners = new Set<() => void>();
const revisions = new Map<string, number>();
function publish(nodeId: string, value: UiMeta) {
  cache = {...cache, [nodeId]: value}; listeners.forEach(fn => fn());
}
export async function refreshUiMeta(nodeId: string) {
  const revision = (revisions.get(nodeId) ?? 0) + 1;
  revisions.set(nodeId, revision);
  const value = await getNodeApiClient(nodeId).request("/api/ui-meta", metaSchema);
  if (revisions.get(nodeId) === revision) publish(nodeId, value);
}
const queues = new Map<string, Promise<unknown>>();
export function patchUiMeta(nodeId: string, threadId: string, patch: Partial<UiMeta[string]>) {
  const task = (queues.get(nodeId) ?? Promise.resolve()).catch(() => {}).then(async () => {
    revisions.set(nodeId, (revisions.get(nodeId) ?? 0) + 1);
    const value = await getNodeApiClient(nodeId).request("/api/ui-meta", metaSchema,
      {method: "PATCH", body: JSON.stringify({threadId, patch})});
    revisions.set(nodeId, (revisions.get(nodeId) ?? 0) + 1);
    publish(nodeId, value);
  });
  queues.set(nodeId, task);
  return task;
}
export function useUiMeta(nodeIds: string[]) {
  const key = [...new Set(nodeIds)].sort().join("\n");
  useEffect(() => {
    const refresh = () => key.split("\n").filter(Boolean).forEach(id => void refreshUiMeta(id).catch(() => {}));
    refresh(); const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [key]);
  return useSyncExternalStore(fn => {listeners.add(fn); return () => {listeners.delete(fn);};}, () => cache);
}
