import { useSyncExternalStore, type SetStateAction } from "react";
import { z } from "zod";
import { RoomDraftPayloadSchema, type RoomDraftPayload } from "../../shared/contracts/rooms";
import { getNodeApiClient } from "./apiClient";
import { isPlainObject, pruneRecordKeys, readPersisted, writePersisted } from "./persistedState";

export const ROOM_DRAFTS_STORAGE_KEY = "syn-ui:room-drafts";
export const ROOM_DRAFT_WATERMARKS_STORAGE_KEY = "syn-ui:room-draft-watermarks";
export const MAX_PERSISTED_ROOM_DRAFTS = 100;
const REMOTE_DRAFT_SYNC_DELAY_MS = 600;

export interface RoomDraft {
  prompt: string;
  quotedRoundId: string | null;
  quotedRoundTargetMemberId: string | null;
  quotedMessageIds: string[];
}

interface DraftWatermark {
  updatedAtMs: number;
  clearedAtMs: number;
}

const empty: RoomDraft = { prompt: "", quotedRoundId: null, quotedRoundTargetMemberId: null, quotedMessageIds: [] };
const drafts = new Map<string, RoomDraft>();
const watermarks = new Map<string, DraftWatermark>();
const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const remoteSyncTailByKey = new Map<string, Promise<void>>();
const inFlightSyncCountByKey = new Map<string, number>();
const listeners = new Set<() => void>();
let cachedRaw: string | null | undefined;
let cachedWatermarksRaw: string | null | undefined;

function readRawStorage(storageKey = ROOM_DRAFTS_STORAGE_KEY): string | null {
  try {
    return globalThis.localStorage?.getItem(storageKey) ?? null;
  } catch {
    return null;
  }
}

function isRoomDraftEntry(v: unknown): v is RoomDraft {
  return (
    isPlainObject(v) &&
    typeof v.prompt === "string" &&
    (v.quotedRoundId === null || typeof v.quotedRoundId === "string") &&
    (v.quotedRoundTargetMemberId === null || typeof v.quotedRoundTargetMemberId === "string") &&
    Array.isArray(v.quotedMessageIds) &&
    v.quotedMessageIds.every((id) => typeof id === "string")
  );
}

function isDraftMapRecord(v: unknown): v is Record<string, RoomDraft> {
  return isPlainObject(v) && Object.values(v).every(isRoomDraftEntry);
}

function isWatermarkEntry(v: unknown): v is DraftWatermark {
  return (
    isPlainObject(v) &&
    typeof v.updatedAtMs === "number" &&
    Number.isFinite(v.updatedAtMs) &&
    v.updatedAtMs >= 0 &&
    typeof v.clearedAtMs === "number" &&
    Number.isFinite(v.clearedAtMs) &&
    v.clearedAtMs >= 0
  );
}

function isWatermarkMapRecord(v: unknown): v is Record<string, DraftWatermark> {
  return isPlainObject(v) && Object.values(v).every(isWatermarkEntry);
}

function isDraftEmpty(d: RoomDraft): boolean {
  return !d.prompt && !d.quotedRoundId && !d.quotedRoundTargetMemberId && d.quotedMessageIds.length === 0;
}

function parseIsoMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function syncCacheFromStorage(): void {
  const raw = readRawStorage(ROOM_DRAFTS_STORAGE_KEY);
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    drafts.clear();
    if (raw !== null) {
      const parsed = readPersisted<Record<string, RoomDraft>>(ROOM_DRAFTS_STORAGE_KEY, {}, isDraftMapRecord);
      for (const [k, v] of Object.entries(parsed)) {
        drafts.set(k, v);
      }
    }
  }
  const wmRaw = readRawStorage(ROOM_DRAFT_WATERMARKS_STORAGE_KEY);
  if (wmRaw !== cachedWatermarksRaw) {
    cachedWatermarksRaw = wmRaw;
    watermarks.clear();
    if (wmRaw !== null) {
      const parsed = readPersisted<Record<string, DraftWatermark>>(ROOM_DRAFT_WATERMARKS_STORAGE_KEY, {}, isWatermarkMapRecord);
      for (const [k, v] of Object.entries(parsed)) {
        watermarks.set(k, v);
      }
    }
  }
}

function persistCacheToStorage(): void {
  const record: Record<string, RoomDraft> = {};
  for (const [k, v] of drafts.entries()) {
    if (!isDraftEmpty(v)) record[k] = v;
  }
  const pruned = pruneRecordKeys(record, MAX_PERSISTED_ROOM_DRAFTS);
  if (Object.keys(pruned).length === 0) {
    writePersisted(ROOM_DRAFTS_STORAGE_KEY, undefined);
  } else {
    writePersisted(ROOM_DRAFTS_STORAGE_KEY, pruned);
  }
  cachedRaw = readRawStorage(ROOM_DRAFTS_STORAGE_KEY);
}

function persistWatermarksToStorage(): void {
  const record: Record<string, DraftWatermark> = {};
  for (const [k, v] of watermarks.entries()) {
    if (v.updatedAtMs > 0 || v.clearedAtMs > 0) record[k] = v;
  }
  const pruned = pruneRecordKeys(record, MAX_PERSISTED_ROOM_DRAFTS);
  if (Object.keys(pruned).length === 0) {
    writePersisted(ROOM_DRAFT_WATERMARKS_STORAGE_KEY, undefined);
  } else {
    writePersisted(ROOM_DRAFT_WATERMARKS_STORAGE_KEY, pruned);
  }
  cachedWatermarksRaw = readRawStorage(ROOM_DRAFT_WATERMARKS_STORAGE_KEY);
}

function getLocalWatermarkMs(key: string): number {
  const wm = watermarks.get(key);
  return wm ? Math.max(wm.updatedAtMs, wm.clearedAtMs) : 0;
}

function nextWatermarkNowMs(key: string): number {
  return Math.max(Date.now(), getLocalWatermarkMs(key) + 1);
}

function recordLocalWatermark(key: string, nowMs: number, cleared: boolean): void {
  const prev = watermarks.get(key);
  const next: DraftWatermark = {
    updatedAtMs: Math.max(prev?.updatedAtMs ?? 0, nowMs),
    clearedAtMs: cleared ? Math.max(prev?.clearedAtMs ?? 0, nowMs) : (prev?.clearedAtMs ?? 0),
  };
  watermarks.delete(key);
  watermarks.set(key, next);
  persistWatermarksToStorage();
}

function emit(): void {
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

function toPayload(draft: RoomDraft, updatedAt: string): RoomDraftPayload {
  return {
    text: draft.prompt,
    quotedRoundId: draft.quotedRoundId,
    quotedRoundTargetMemberId: draft.quotedRoundTargetMemberId,
    quotedMessageIds: [...draft.quotedMessageIds],
    updatedAt,
  };
}

function cancelDebounce(key: string): void {
  const timer = debounceTimers.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    debounceTimers.delete(key);
  }
}

function pushRemoteDraft(
  key: string,
  nodeId: string,
  roomId: string,
  draft: RoomDraft,
  updatedAt = new Date().toISOString(),
): void {
  if (!nodeId || !roomId) return;
  const payload = toPayload(draft, updatedAt);
  const existingTail = remoteSyncTailByKey.get(key);
  inFlightSyncCountByKey.set(key, (inFlightSyncCountByKey.get(key) ?? 0) + 1);
  const send = async () => {
    try {
      await getNodeApiClient(nodeId).request(
        `/api/rooms/${encodeURIComponent(roomId)}/draft`,
        z.object({ ok: z.literal(true), draft: RoomDraftPayloadSchema }),
        { method: "PUT", body: JSON.stringify(payload) },
      );
    } catch (err) {
      console.debug("[roomDraft] remote draft sync skipped:", err);
    }
  };
  const run = (
    existingTail
      ? existingTail
          .catch((err) => {
            console.debug("[roomDraft] prior remote draft sync settled with error:", err);
          })
          .then(send)
      : send()
  ).finally(() => {
    const remaining = (inFlightSyncCountByKey.get(key) ?? 1) - 1;
    if (remaining <= 0) {
      inFlightSyncCountByKey.delete(key);
      if (remoteSyncTailByKey.get(key) === run) remoteSyncTailByKey.delete(key);
    } else {
      inFlightSyncCountByKey.set(key, remaining);
    }
  });
  remoteSyncTailByKey.set(key, run);
}

function scheduleRemoteSync(key: string, nodeId: string, roomId: string, draft: RoomDraft, updatedAt: string): void {
  cancelDebounce(key);
  const timer = setTimeout(() => {
    debounceTimers.delete(key);
    pushRemoteDraft(key, nodeId, roomId, draft, updatedAt);
  }, REMOTE_DRAFT_SYNC_DELAY_MS);
  debounceTimers.set(key, timer);
}

export function hydrateRoomDraftFromRemote(
  nodeId: string,
  roomId: string,
  remote?: RoomDraftPayload | null,
): void {
  if (!remote) return;
  syncCacheFromStorage();
  const key = JSON.stringify([nodeId, roomId]);
  if ((inFlightSyncCountByKey.get(key) ?? 0) > 0 || debounceTimers.has(key)) return;
  const localWatermarkMs = getLocalWatermarkMs(key);
  const remoteUpdatedAtMs = parseIsoMs(remote.updatedAt);
  if (localWatermarkMs > 0 && remoteUpdatedAtMs <= localWatermarkMs) return;
  const existing = drafts.get(key) ?? empty;
  if (!isDraftEmpty(existing)) return;
  const hydrated: RoomDraft = {
    prompt: remote.text ?? "",
    quotedRoundId: remote.quotedRoundId ?? null,
    quotedRoundTargetMemberId: remote.quotedRoundTargetMemberId ?? null,
    quotedMessageIds: Array.isArray(remote.quotedMessageIds) ? [...remote.quotedMessageIds] : [],
  };
  if (isDraftEmpty(hydrated)) return;
  drafts.delete(key);
  drafts.set(key, hydrated);
  persistCacheToStorage();
  emit();
}

export function useRoomDraft(nodeId: string, roomId: string) {
  const key = JSON.stringify([nodeId, roomId]);
  const read = () => {
    syncCacheFromStorage();
    return drafts.get(key) ?? empty;
  };
  const draft = useSyncExternalStore(subscribe, read, read);

  function field<K extends keyof RoomDraft>(name: K) {
    return (action: SetStateAction<RoomDraft[K]>) => {
      const prev = read();
      const value = typeof action === "function" ? action(prev[name]) : action;
      const next: RoomDraft = { ...prev, [name]: value };
      const nowMs = nextWatermarkNowMs(key);
      const emptyNow = isDraftEmpty(next);
      drafts.delete(key);
      if (!emptyNow) {
        drafts.set(key, next);
      }
      persistCacheToStorage();
      recordLocalWatermark(key, nowMs, emptyNow);
      emit();
      scheduleRemoteSync(key, nodeId, roomId, next, new Date(nowMs).toISOString());
    };
  }

  function clearSent() {
    if (read() !== draft) return;
    cancelDebounce(key);
    const nowMs = nextWatermarkNowMs(key);
    drafts.delete(key);
    persistCacheToStorage();
    recordLocalWatermark(key, nowMs, true);
    emit();
    pushRemoteDraft(key, nodeId, roomId, empty, new Date(nowMs).toISOString());
  }

  return { draft, field, clearSent };
}
