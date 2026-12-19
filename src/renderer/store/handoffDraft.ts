import { useSyncExternalStore } from "react";
import { z } from "zod";

const Draft = z.object({
  note: z.string(),
  agent: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  permissionMode: z.enum(["ask", "auto", "bypass"]).nullable().optional(),
  referencedThreadIds: z.array(z.string()).optional(),
  workflowIds: z.array(z.string()).optional(),
  requestId: z.string().optional(),
  sourceCommand: z.string().optional(),
});
type Draft = z.infer<typeof Draft>;
const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function readDraft(scope: string) {
  if (drafts.has(scope)) return drafts.get(scope);
  try {
    const raw = sessionStorage.getItem("syn-handoff:" + scope);
    if (raw) drafts.set(scope, Draft.parse(JSON.parse(raw)));
  } catch { /* Keep working in memory if session storage is unavailable. */ }
  return drafts.get(scope);
}

export function setHandoffDraft(scope: string, draft?: Draft) {
  if (draft) drafts.set(scope, draft);
  else drafts.delete(scope);
  try {
    if (draft) sessionStorage.setItem("syn-handoff:" + scope, JSON.stringify(draft));
    else sessionStorage.removeItem("syn-handoff:" + scope);
  } catch { /* Session-only storage is optional. */ }
  for (const listener of listeners) listener();
}

export function openHandoff(scope: string, note = "", sourceCommand?: string) {
  if (!readDraft(scope)) setHandoffDraft(scope, { note, sourceCommand });
}

export function useHandoffDraft(scope: string) {
  return useSyncExternalStore(subscribe, () => readDraft(scope), () => undefined);
}
