import type { SendMessageRequest } from "../../shared/protocol";

export type Files = NonNullable<SendMessageRequest["attachments"]>;
export type DraftAttachmentEntry =
  | { kind: "file"; file: File }
  | { kind: "uploaded"; attachment: Files[number] };

const MAX_DRAFT_ATTACHMENT_KEYS = 32;
export const MAX_ATTACHMENTS_PER_DRAFT = 20;
const DRAFT_ATTACHMENTS_STORAGE_KEY = "syn-ui:draft-attachments:v1";
const draftAttachmentsByKey = new Map<string, DraftAttachmentEntry[]>();
const draftNoticesByKey = new Map<string, string>();
const draftAttachmentListeners = new Set<() => void>();

function readPersistedDraftMap(): Record<string, Files> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(DRAFT_ATTACHMENTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, Files> = {};
    for (const [k, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const valid = list
        .filter((item): item is Files[number] =>
          Boolean(item && typeof item === "object" && typeof (item as { relPath?: unknown }).relPath === "string" && (item as { relPath: string }).relPath.trim()),
        )
        .slice(0, MAX_ATTACHMENTS_PER_DRAFT);
      if (valid.length) out[k] = valid;
    }
    return out;
  } catch {
    return {};
  }
}

function writePersistedDraftMap(map: Record<string, Files>) {
  try {
    if (typeof localStorage === "undefined") return;
    const keys = Object.keys(map);
    if (!keys.length) {
      localStorage.removeItem(DRAFT_ATTACHMENTS_STORAGE_KEY);
      return;
    }
    const bounded: Record<string, Files> = {};
    for (const k of keys.slice(-MAX_DRAFT_ATTACHMENT_KEYS)) {
      bounded[k] = map[k].slice(0, MAX_ATTACHMENTS_PER_DRAFT);
    }
    localStorage.setItem(DRAFT_ATTACHMENTS_STORAGE_KEY, JSON.stringify(bounded));
  } catch (err) {
    console.warn("[draftAttachments] persist failed:", err);
  }
}

function persistUploadedForKey(key: string, entries: readonly DraftAttachmentEntry[]) {
  const uploaded = entries
    .filter((e): e is Extract<DraftAttachmentEntry, { kind: "uploaded" }> => e.kind === "uploaded")
    .map((e) => e.attachment);
  const map = readPersistedDraftMap();
  if (uploaded.length) map[key] = uploaded;
  else delete map[key];
  writePersistedDraftMap(map);
}

export function notifyDraftAttachments() {
  for (const fn of draftAttachmentListeners) fn();
}

export function canAcceptDraftKey(key: string) {
  return draftAttachmentsByKey.has(key) || draftAttachmentsByKey.size < MAX_DRAFT_ATTACHMENT_KEYS;
}

export function writeDraftEntries(key: string, entries: DraftAttachmentEntry[]) {
  draftAttachmentsByKey.delete(key);
  if (entries.length > 0) {
    if (!canAcceptDraftKey(key)) {
      draftNoticesByKey.set(key, "附件草稿较多，本次未加入；请先发送或清理其他对话的附件");
    } else {
      draftAttachmentsByKey.set(key, entries);
      persistUploadedForKey(key, entries);
    }
  } else {
    draftNoticesByKey.delete(key);
    persistUploadedForKey(key, []);
  }
  notifyDraftAttachments();
}

export function getDraftAttachments(key: string): DraftAttachmentEntry[] {
  const mem = draftAttachmentsByKey.get(key);
  if (mem) return mem;
  const persisted = readPersistedDraftMap()[key];
  if (!persisted?.length) return [];
  const restored: DraftAttachmentEntry[] = persisted.map((attachment) => ({ kind: "uploaded", attachment }));
  if (canAcceptDraftKey(key)) draftAttachmentsByKey.set(key, restored);
  return restored;
}

export function clearDraftNotice(key: string) {
  if (!draftNoticesByKey.delete(key)) return;
  notifyDraftAttachments();
}

export function clearDraftAttachments(key?: string) {
  if (key === undefined) {
    draftAttachmentsByKey.clear();
    draftNoticesByKey.clear();
    writePersistedDraftMap({});
  } else {
    draftAttachmentsByKey.delete(key);
    draftNoticesByKey.delete(key);
    persistUploadedForKey(key, []);
  }
  notifyDraftAttachments();
}

export function subscribeDraftAttachments(listener: () => void) {
  draftAttachmentListeners.add(listener);
  return () => { draftAttachmentListeners.delete(listener); };
}

export function getDraftNotice(key: string) {
  return draftNoticesByKey.get(key) ?? "";
}
export function setDraftNotice(key: string, message: string) {
  if (message) draftNoticesByKey.set(key, message);
  else draftNoticesByKey.delete(key);
  notifyDraftAttachments();
}
