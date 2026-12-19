import { create } from "zustand";
import type { PermissionMode } from "../../shared/protocol";
import { canAcceptDraftKey, clearDraftAttachments, getDraftAttachments, setDraftNotice, writeDraftEntries, type DraftAttachmentEntry } from "./draftAttachments";
import { getState, setState, type DraftChat } from "./nodeConnectionStore";
import { registerDraftHasEnhancements, updateDraftChat } from "./draftModelStore";

export interface ComposerFragment { id: string; kind: "paste" | "terminal" | "subagent"; text: string }
export interface ComposerDraft {
  text: string; refs: string[]; workflows: string[]; cursor: number;
  fragments: ComposerFragment[];
}
interface Entry {
  draft?: ComposerDraft;
  stashes: ComposerDraft[];
  fragments: ComposerFragment[];
  botPermission?: { mode: PermissionMode };
}
const empty = (): Entry => ({ stashes: [], fragments: [] });
export const draftStorageKey = (key: string) => `syn-composer-v1:${key}`;
export function draftChatScopeKey(draft: { nodeId: string; projectId: string; draftId?: string }): string {
  const id = draft.draftId?.trim();
  return id ? `${draft.nodeId}:${draft.projectId}:${id}` : `${draft.nodeId}:${draft.projectId}`;
}
export const useComposerEnhancements = create<{
  entries: Record<string, Entry>;
  failedDraftsByKey: Record<string, DraftChat>;
}>(() => ({ entries: {}, failedDraftsByKey: {} }));
export const isLongPaste = (text: string) => text.split(/\r?\n/).length >= 15 || text.length >= 1500;
export const combinedText = (text: string, fragments: ComposerFragment[]) => text + fragments.map(f => f.text).join("");
export function mergeFailedDraftText(failedDraft: string, currentText: string): string {
  if (!failedDraft) return currentText;
  if (!currentText.trim()) return failedDraft;
  if (currentText.includes(failedDraft)) return currentText;
  return `${failedDraft}\n\n${currentText}`;
}
export function restoreFailedDraftChat(params: {
  draftKey: string;
  failedText: string;
  workflows: readonly string[];
  refs: readonly string[];
  submittedDraftSnapshot: DraftChat;
  submittedDraft?: { nodeId: string; projectId: string; draftId?: string };
  restoreAttachments?: (targetKey: string) => void;
}) {
  const { draftKey, failedText, workflows, refs, submittedDraftSnapshot, submittedDraft, restoreAttachments } = params;
  const submitted = submittedDraft ?? {
    nodeId: submittedDraftSnapshot.nodeId,
    projectId: submittedDraftSnapshot.projectId,
    draftId: submittedDraftSnapshot.draftId,
  };
  const isSameIdentity = (d: DraftChat | undefined): d is DraftChat =>
    Boolean(d && d.nodeId === submitted.nodeId && d.projectId === submitted.projectId && d.draftId === submitted.draftId);
  const st = getState();
  if (isSameIdentity(st.draftChat)) {
    const targetKey = draftChatScopeKey(st.draftChat);
    const currentText = st.draftChat.text ?? getComposerEntry(targetKey).draft?.text ?? "";
    const mergedText = mergeFailedDraftText(failedText, currentText);
    const mergedWorkflows = [...new Set([...workflows, ...(st.draftChat.workflowIds ?? [])])];
    const mergedRefs = [...new Set([...refs, ...(st.draftChat.referencedThreadIds ?? [])])];
    updateDraftChat({ text: mergedText, workflowIds: mergedWorkflows, referencedThreadIds: mergedRefs });
    restoreAttachments?.(targetKey);
    if (mergedText) {
      const prevEntry = getComposerEntry(targetKey);
      saveComposerDraft(targetKey, {
        text: mergedText,
        refs: mergedRefs,
        workflows: mergedWorkflows,
        cursor: mergedText.length,
        fragments: prevEntry.fragments,
      });
    }
    return;
  }
  const submittedKey = draftChatScopeKey(submitted);
  const prevEntry = getComposerEntry(submittedKey);
  const matchedSaved = isSameIdentity(st.savedDraftChat) ? st.savedDraftChat : undefined;
  const currentText = matchedSaved?.text ?? prevEntry.draft?.text ?? "";
  const mergedText = mergeFailedDraftText(failedText, currentText);
  const mergedWorkflows = [...new Set([...workflows, ...(matchedSaved?.workflowIds ?? prevEntry.draft?.workflows ?? [])])];
  const mergedRefs = [...new Set([...refs, ...(matchedSaved?.referencedThreadIds ?? prevEntry.draft?.refs ?? [])])];
  const restoredDraft: DraftChat = {
    ...submittedDraftSnapshot,
    nodeId: submitted.nodeId,
    projectId: submitted.projectId,
    draftId: submitted.draftId,
    text: mergedText,
    workflowIds: mergedWorkflows,
    referencedThreadIds: mergedRefs,
  };
  useComposerEnhancements.setState((s) => ({
    failedDraftsByKey: { ...s.failedDraftsByKey, [submittedKey]: restoredDraft },
  }));
  if (!st.savedDraftChat || isSameIdentity(st.savedDraftChat)) {
    setState({ savedDraftChat: restoredDraft });
  }
  restoreAttachments?.(submittedKey);
  if (mergedText || mergedWorkflows.length || mergedRefs.length || prevEntry.fragments.length) {
    saveComposerDraft(submittedKey, {
      text: mergedText,
      refs: mergedRefs,
      workflows: mergedWorkflows,
      cursor: mergedText.length,
      fragments: prevEntry.fragments,
    });
  }
}
function validDraft(value: unknown): value is ComposerDraft {
  if (!value || typeof value !== "object") return false;
  const d = value as ComposerDraft;
  return typeof d.text === "string" && Number.isInteger(d.cursor) && Array.isArray(d.refs) && d.refs.every(x => typeof x === "string") &&
    Array.isArray(d.workflows) && d.workflows.every(x => typeof x === "string") && Array.isArray(d.fragments) &&
    d.fragments.every(f => f && typeof f.id === "string" && typeof f.text === "string" && ["paste", "terminal", "subagent"].includes(f.kind));
}
export function getComposerEntry(key: string): Entry {
  const cached = useComposerEnhancements.getState().entries[key];
  if (cached) return cached;
  let entry = empty();
  try {
    const raw = localStorage.getItem(draftStorageKey(key));
    if (raw) {
      const parsed = JSON.parse(raw);
      if ((parsed.draft === undefined || validDraft(parsed.draft)) && Array.isArray(parsed.stashes) && parsed.stashes.every(validDraft)) {
        entry = { draft: parsed.draft, stashes: parsed.stashes, fragments: parsed.draft?.fragments ?? [] };
      } else localStorage.removeItem(draftStorageKey(key));
    }
  } catch {
    try { localStorage.removeItem(draftStorageKey(key)); } catch { /* Storage may be unavailable. */ }
  }
  useComposerEnhancements.setState(s => ({ entries: { ...s.entries, [key]: entry } }));
  return entry;
}
function update(key: string, entry: Entry) {
  useComposerEnhancements.setState(s => ({ entries: { ...s.entries, [key]: entry } }));
  try {
    const raw = JSON.stringify({ draft: entry.draft, stashes: entry.stashes.filter(hasStashText) });
    if (!entry.draft && !entry.stashes.length) localStorage.removeItem(draftStorageKey(key));
    else localStorage.setItem(draftStorageKey(key), raw);
  } catch { /* Memory state remains usable when storage is denied/full. */ }
}
export function saveComposerDraft(key: string, draft: ComposerDraft) {
  update(key, { ...getComposerEntry(key), draft: draft.text || draft.fragments.length ? draft : undefined, fragments: draft.fragments });
}
// File handles stay in this window only. Releasing a stash also releases its handles.
const stashInputs = new WeakMap<ComposerDraft, { files: DraftAttachmentEntry[]; botPermission?: Entry["botPermission"] }>();
function hasStashText(draft: ComposerDraft) {
  return Boolean(combinedText(draft.text, draft.fragments).trim() || draft.refs.length || draft.workflows.length);
}
export function stashComposerDraft(key: string, draft: ComposerDraft) {
  const files = getDraftAttachments(key);
  if (!hasStashText(draft) && !files.length) return false;
  const entry = getComposerEntry(key);
  stashInputs.set(draft, { files, botPermission: entry.botPermission });
  if (files.length) clearDraftAttachments(key);
  update(key, { draft: undefined, fragments: [], stashes: [...entry.stashes, draft] });
  return true;
}
export function swapComposerStash(key: string, index: number, current: ComposerDraft) {
  const draft = getComposerEntry(key).stashes[index];
  if (!draft) return;
  const { files, botPermission } = stashInputs.get(draft) ?? {};
  if (files?.length && !canAcceptDraftKey(key)) {
    setDraftNotice(key, "附件草稿较多，请先发送或清理其他对话的附件");
    return;
  }
  removeComposerStash(key, index);
  stashComposerDraft(key, current);
  if (files?.length) writeDraftEntries(key, files);
  setComposerBotPermission(key, botPermission?.mode);
  return draft;
}
export function removeComposerStash(key: string, index: number) {
  const entry = getComposerEntry(key);
  update(key, { ...entry, stashes: entry.stashes.filter((_, i) => i !== index) });
}
// Explicit bot permissions stay with the unsent input, never in persistent storage.
export function setComposerBotPermission(key: string, mode?: PermissionMode) {
  const entry = getComposerEntry(key);
  if (!mode && !entry.botPermission) return;
  update(key, { ...entry, botPermission: mode ? { mode } : undefined });
}
export function clearComposerDraft(key: string, opts?: { keepBotPermission?: boolean }) {
  const entry = getComposerEntry(key);
  update(key, { ...entry, draft: undefined, fragments: [], botPermission: opts?.keepBotPermission ? entry.botPermission : undefined });
}
export function setComposerFragments(key: string, fragments: ComposerFragment[]) {
  const entry = getComposerEntry(key);
  const nextDraft = entry.draft
    ? (entry.draft.text || fragments.length ? { ...entry.draft, fragments } : undefined)
    : (fragments.length ? { text: "", refs: [], workflows: [], cursor: 0, fragments } : undefined);
  update(key, { ...entry, fragments, draft: nextDraft });
}
export function pushComposerFragment(key: string, text: string, kind: ComposerFragment["kind"]) {
  if ((kind === "terminal" || kind === "subagent") && !text.trim()) return;
  setComposerFragments(key, [...getComposerEntry(key).fragments, { id: crypto.randomUUID(), text, kind }]);
  if (kind === "terminal" || kind === "subagent") window.dispatchEvent(new CustomEvent("syn-composer-focus", { detail: key }));
}

export function hasComposerDraftContent(key: string): boolean {
  const entry = getComposerEntry(key);
  return Boolean(entry.draft?.text?.trim() || entry.fragments.length || entry.stashes.length || getDraftAttachments(key).length);
}

registerDraftHasEnhancements((draft) => hasComposerDraftContent(draftChatScopeKey(draft)));
