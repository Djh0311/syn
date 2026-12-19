import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import type {
  ActiveRoomMemberStream, DiscussionRoom, DiscussionRoomDetailResponse, DiscussionRoomSummary,
  RoomMember, RoomMessage, RoomRoundResponse, RoomStreamWsEvent, RoomUpdatedWsEvent,
} from "../../shared/contracts/rooms";
import { registerRoomsWsHooks } from "./roomsWsBridge";
import { registerRoomsStoreMutators } from "./roomsStoreBridge";
import { hydrateRoomDraftFromRemote } from "./roomDraft";
import { clearDiscussionRoom, getRoom, getSelectedRoomSnapshot, listRooms, updateRoom } from "./roomsClient";

export const ROOMS_STALE_MS = 30_000;
export const ROOMS_REQUEST_TIMEOUT_MS = 4_000;
export const MAX_ROOM_DETAIL_CACHE = 24;

export interface NodeRoomsSummarySlice { items: DiscussionRoomSummary[]; loadedAt: number; loading: boolean; error?: string }
export interface RoomDetailCacheEntry {
  room: DiscussionRoom;
  activeStreams: Record<string, ActiveRoomMemberStream>;
  lastSeqByStream: Record<string, number>;
  hydratedAt: number;
  loading?: boolean;
  error?: string;
}

const listeners = new Set<() => void>();
let summariesByNode: Record<string, NodeRoomsSummarySlice> = {};
const detailsByKey = new Map<string, RoomDetailCacheEntry>();
const inFlightSummaryByNode = new Map<string, Promise<void>>();
interface InFlightSummaryOverlay {
  upserted: Map<string, DiscussionRoomSummary>;
  removed: Set<string>;
}
const inFlightSummaryOverlayByNode = new Map<string, InFlightSummaryOverlay>();
const detailRequestGenByKey = new Map<string, number>();
const liveMutationGenByKey = new Map<string, number>();
const liveRoomMetaGenByKey = new Map<string, number>();
const liveStreamGenByKey = new Map<string, number>();
const inFlightDetailByKey = new Map<
  string,
  { gen: number; promise: Promise<DiscussionRoomDetailResponse | undefined> }
>();

function bumpLiveMutation(key: string, kind: "meta" | "stream" | "both"): number {
  const next = (liveMutationGenByKey.get(key) ?? 0) + 1;
  liveMutationGenByKey.set(key, next);
  if (kind === "meta" || kind === "both") liveRoomMetaGenByKey.set(key, next);
  if (kind === "stream" || kind === "both") liveStreamGenByKey.set(key, next);
  return next;
}

function isRunningStream(stream: { phase?: string } | null | undefined): boolean {
  return stream?.phase === "started" || stream?.phase === "delta";
}

const detailKey = (nodeId: string, roomId: string) => `${nodeId}::${roomId}`;
const streamKey = (roundId: string, memberId: string) => `${roundId}::${memberId}`;
const emit = () => { for (const fn of listeners) fn(); };
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const timeoutSignal = (ms: number) =>
  typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(ms) : undefined;
const toDetailResponse = (e: RoomDetailCacheEntry): DiscussionRoomDetailResponse => ({ ...e.room, activeStreams: Object.values(e.activeStreams) });

function touchDetail(key: string, entry: RoomDetailCacheEntry): void {
  detailsByKey.delete(key);
  detailsByKey.set(key, entry);
  while (detailsByKey.size > MAX_ROOM_DETAIL_CACHE) {
    const oldest = detailsByKey.keys().next().value;
    if (oldest === undefined) break;
    detailsByKey.delete(oldest);
  }
}

function toSummary(room: DiscussionRoom | DiscussionRoomSummary): DiscussionRoomSummary {
  if ("messageCount" in room) return room;
  return {
    roomId: room.roomId, title: room.title, topic: room.topic, mode: room.mode,
    ...(room.evalMode !== undefined ? { evalMode: room.evalMode } : {}),
    ...(room.stewardEnabled !== undefined ? { stewardEnabled: room.stewardEnabled } : {}),
    ...(room.stewardMemberId !== undefined ? { stewardMemberId: room.stewardMemberId } : {}),
    ...(room.targetProjectId !== undefined ? { targetProjectId: room.targetProjectId } : {}),
    ...(room.lastSeq !== undefined ? { lastSeq: room.lastSeq } : {}),
    members: room.members,
    archived: room.archived, messageCount: room.messages.length, trimmedCount: room.trimmedCount,
    createdAt: room.createdAt, updatedAt: room.updatedAt,
  };
}

function isNewerOrEqualMsg(candidate: RoomMessage, existing: RoomMessage): boolean {
  const candSeq = candidate.seq ?? 0;
  const existSeq = existing.seq ?? 0;
  if (candSeq !== existSeq) return candSeq >= existSeq;
  if (candidate.updatedAt && existing.updatedAt) return candidate.updatedAt >= existing.updatedAt;
  if (candidate.updatedAt && !existing.updatedAt) return true;
  if (!candidate.updatedAt && existing.updatedAt) return false;
  return true;
}

function upsertMsg(messages: RoomMessage[], next: RoomMessage): RoomMessage[] {
  const idx = messages.findIndex((m) => m.messageId === next.messageId);
  if (idx < 0) return [...messages, next];
  if (!isNewerOrEqualMsg(next, messages[idx]!)) return messages;
  const copy = messages.slice();
  copy[idx] = next;
  return copy;
}

export function useNodeRoomSummaries(): Record<string, NodeRoomsSummarySlice> {
  return useSyncExternalStore(subscribe, () => summariesByNode, () => summariesByNode);
}

export function useRoomDetail(nodeId: string, roomId: string): RoomDetailCacheEntry | undefined {
  const key = detailKey(nodeId, roomId);
  return useSyncExternalStore(subscribe, () => detailsByKey.get(key), () => undefined);
}

// Edits belong to the room, so leaving the view cannot discard them or stop the save.
type MemberEdit = { nodeId: string; roomId: string; members: RoomMember[]; saving: boolean; onError: (err: unknown) => void };
const memberEdits = new Map<string, MemberEdit>();

export function useRoomMemberDraft(nodeId: string, roomId: string) {
  const key = detailKey(nodeId, roomId);
  return useSyncExternalStore(subscribe, () => memberEdits.get(key)?.members, () => undefined);
}

export function queueRoomMembers(nodeId: string, roomId: string, members: RoomMember[], onError: MemberEdit["onError"]) {
  const key = detailKey(nodeId, roomId);
  const edit = memberEdits.get(key);
  if (edit) edit.members = members;
  else memberEdits.set(key, { nodeId, roomId, members, saving: false, onError });
  emit();
  void saveRoomMembers(nodeId, roomId);
}

async function saveRoomMembers(nodeId: string, roomId: string) {
  const key = detailKey(nodeId, roomId);
  const edit = memberEdits.get(key);
  const hasRunningStreams = Object.values(detailsByKey.get(key)?.activeStreams ?? {}).some(isRunningStream);
  if (!edit || edit.saving || hasRunningStreams) return;
  const members = edit.members;
  edit.saving = true;
  try {
    await updateRoom(nodeId, roomId, { members });
  } catch (err) {
    if (memberEdits.get(key) === edit && edit.members === members) edit.onError(err);
  } finally {
    edit.saving = false;
    if (memberEdits.get(key) === edit) {
      if (edit.members !== members) void saveRoomMembers(nodeId, roomId);
      else { memberEdits.delete(key); emit(); }
    }
  }
}

export interface ApplyRoomDetailOptions {
  preserveRoomMeta?: boolean;
  preserveLiveStreams?: boolean;
}

export function applyRoomDetail(
  nodeId: string,
  detail: DiscussionRoomDetailResponse,
  opts?: ApplyRoomDetailOptions,
): void {
  const key = detailKey(nodeId, detail.roomId);
  const cur = detailsByKey.get(key);
  const preserveRoomMeta = Boolean(opts?.preserveRoomMeta && cur);
  const preserveLiveStreams = Boolean(opts?.preserveLiveStreams && cur);
  const preserveLiveMutations = preserveRoomMeta || preserveLiveStreams;
  const isStaleBySeq = Boolean(
    cur &&
      typeof cur.room.lastSeq === "number" &&
      typeof detail.lastSeq === "number" &&
      detail.lastSeq < cur.room.lastSeq,
  );
  const isStaleByTime = Boolean(
    cur &&
      cur.room.updatedAt &&
      detail.updatedAt &&
      detail.updatedAt < cur.room.updatedAt &&
      (typeof cur.room.lastSeq !== "number" ||
        typeof detail.lastSeq !== "number" ||
        detail.lastSeq <= cur.room.lastSeq),
  );
  const isStaleDetail = isStaleBySeq || isStaleByTime;
  const curById = new Map(cur?.room.messages.map((m) => [m.messageId, m]) ?? []);
  const detailRoundIds = new Set(detail.messages.map((m) => m.roundId));
  const mergedMessages = detail.messages.map((m) => {
    const existing = curById.get(m.messageId);
    return existing && !isNewerOrEqualMsg(m, existing) ? existing : m;
  });
  const seenMessageIds = new Set(mergedMessages.map((m) => m.messageId));
  if (cur) {
    for (const m of cur.room.messages) {
      if (seenMessageIds.has(m.messageId)) continue;
      if (m.messageId.startsWith("msg_opt_")) {
        if (!preserveLiveStreams) continue;
        const hasLiveOptStream = Object.values(cur.activeStreams).some(
          (s) => s.roundId === m.roundId && isRunningStream(s),
        );
        if (!hasLiveOptStream) continue;
      }
      if (isStaleDetail || preserveLiveMutations || (m.kind !== "user" && detailRoundIds.has(m.roundId))) {
        seenMessageIds.add(m.messageId);
        mergedMessages.push(m);
      }
    }
  }
  const revealedRoundIds = new Set<string>();
  const settledKeys = new Set<string>();
  const completedAttempts = new Set(mergedMessages.map(m => m.messageId));
  for (const m of mergedMessages) {
    if (m.kind === "blind_reveal") revealedRoundIds.add(m.roundId);
    if (m.kind !== "user" && m.memberId && m.status === "ok") {
      settledKeys.add(`${m.roundId}::${m.memberId}::${m.kind}`);
    }
  }
  const isStreamSettled = (s: ActiveRoomMemberStream): boolean => {
    if (s.kind === "blind_answer" && revealedRoundIds.has(s.roundId)) return true;
    return s.attemptId
      ? completedAttempts.has(s.attemptId)
      : settledKeys.has(`${s.roundId}::${s.memberId}::${s.kind}`);
  };
  const activeStreams: Record<string, ActiveRoomMemberStream> = {};
  const lastSeqByStream: Record<string, number> = { ...(cur?.lastSeqByStream ?? {}) };
  for (const s of detail.activeStreams ?? []) {
    if (s.kind === "blind_answer" && revealedRoundIds.has(s.roundId)) continue;
    const sk = streamKey(s.roundId, s.memberId);
    const curStream = cur?.activeStreams[sk];
    const curSeq = curStream?.attemptId === s.attemptId ? cur?.lastSeqByStream[sk] : undefined;
    if (isStreamSettled(s)) {
      lastSeqByStream[sk] = curSeq !== undefined ? Math.max(curSeq, s.seq) : s.seq;
      continue;
    }
    if (
      preserveLiveStreams &&
      curStream &&
      !isStreamSettled(curStream) &&
      curStream.attemptId !== s.attemptId &&
      isRunningStream(curStream)
    ) {
      activeStreams[sk] = curStream;
      lastSeqByStream[sk] = cur?.lastSeqByStream[sk] ?? curStream.seq;
    } else if (curSeq !== undefined && curSeq > s.seq) {
      if (curStream) activeStreams[sk] = curStream;
      lastSeqByStream[sk] = curSeq;
    } else {
      activeStreams[sk] = s;
      lastSeqByStream[sk] = s.seq;
    }
  }
  if ((preserveLiveStreams || isStaleDetail) && cur) {
    for (const [sk, curStream] of Object.entries(cur.activeStreams)) {
      if (activeStreams[sk] || isStreamSettled(curStream)) continue;
      if (isRunningStream(curStream) || (curStream.masked && curStream.kind === "blind_answer")) {
        activeStreams[sk] = curStream;
        lastSeqByStream[sk] = Math.max(lastSeqByStream[sk] ?? 0, cur.lastSeqByStream[sk] ?? curStream.seq);
      }
    }
  }
  const { activeStreams: _ignored, ...incomingRoom } = detail;
  const keepCurMeta = Boolean(cur && (isStaleDetail || preserveRoomMeta));
  const baseRoom: DiscussionRoom = keepCurMeta && cur
    ? {
        ...cur.room,
        ...(cur.room.draft === undefined && incomingRoom.draft !== undefined ? { draft: incomingRoom.draft } : {}),
        ...(cur.room.exports === undefined && incomingRoom.exports !== undefined ? { exports: incomingRoom.exports } : {}),
        ...(cur.room.roomMemoryUpdatedAt === undefined && incomingRoom.roomMemoryUpdatedAt !== undefined
          ? { roomMemoryUpdatedAt: incomingRoom.roomMemoryUpdatedAt }
          : {}),
        trimmedCount: Math.max(cur.room.trimmedCount ?? 0, incomingRoom.trimmedCount ?? 0),
        ...(cur.room.lastSeq !== undefined || incomingRoom.lastSeq !== undefined
          ? { lastSeq: Math.max(cur.room.lastSeq ?? 0, incomingRoom.lastSeq ?? 0) }
          : {}),
        updatedAt:
          cur.room.updatedAt >= incomingRoom.updatedAt ? cur.room.updatedAt : incomingRoom.updatedAt,
      }
    : incomingRoom;
  const nextUnrevealed = baseRoom.unrevealedRoundIds?.filter((roundId) => !revealedRoundIds.has(roundId));
  const nextRoom: DiscussionRoom = {
    ...baseRoom,
    ...(baseRoom.unrevealedRoundIds !== undefined ? { unrevealedRoundIds: nextUnrevealed } : {}),
    messages: mergedMessages,
  };
  touchDetail(key, {
    room: nextRoom,
    activeStreams,
    lastSeqByStream,
    hydratedAt: Date.now(),
    loading: false,
  });
  hydrateRoomDraftFromRemote(nodeId, detail.roomId, detail.draft);
  emit();
  void saveRoomMembers(nodeId, detail.roomId);
}

export function applyRoomSummaryUpsert(nodeId: string, room: DiscussionRoom | DiscussionRoomSummary): void {
  const summary = toSummary(room);
  const overlay = inFlightSummaryOverlayByNode.get(nodeId);
  if (overlay) {
    overlay.removed.delete(summary.roomId);
    overlay.upserted.delete(summary.roomId);
    overlay.upserted.set(summary.roomId, summary);
  }
  const prev = summariesByNode[nodeId]?.items ?? [];
  summariesByNode = { ...summariesByNode, [nodeId]: { items: [summary, ...prev.filter((r) => r.roomId !== summary.roomId)], loadedAt: Date.now(), loading: false } };
  const key = detailKey(nodeId, summary.roomId);
  const existing = detailsByKey.get(key);
  if (existing && !("messageCount" in room)) {
    bumpLiveMutation(key, "meta");
    touchDetail(key, { ...existing, room, hydratedAt: Date.now(), loading: false });
  }
  emit();
}

export function patchRoomMetaOptimistic(
  nodeId: string,
  roomId: string,
  patch: Partial<Pick<DiscussionRoom, "stewardEnabled" | "stewardMemberId" | "evalMode">>,
): (() => void) | undefined {
  const key = detailKey(nodeId, roomId);
  const cur = detailsByKey.get(key);
  if (!cur) return undefined;
  const prevRoom = cur.room;
  const nextRoom: DiscussionRoom = { ...prevRoom, ...patch };
  bumpLiveMutation(key, "meta");
  touchDetail(key, { ...cur, room: nextRoom, hydratedAt: Date.now() });
  const prevSlice = summariesByNode[nodeId];
  if (prevSlice) {
    summariesByNode = {
      ...summariesByNode,
      [nodeId]: {
        ...prevSlice,
        items: prevSlice.items.map((item) => (item.roomId === roomId ? { ...item, ...patch } : item)),
      },
    };
  }
  emit();
  return () => {
    const restoreFields = <T extends object>(target: T): T => {
      const next: Record<string, unknown> = { ...(target as Record<string, unknown>) };
      for (const field of Object.keys(patch) as Array<keyof typeof patch>) {
        if (prevRoom[field] === undefined) delete next[field];
        else next[field] = prevRoom[field];
      }
      return next as T;
    };
    const latest = detailsByKey.get(key);
    if (latest) {
      bumpLiveMutation(key, "meta");
      touchDetail(key, { ...latest, room: restoreFields(latest.room) });
    }
    const latestSlice = summariesByNode[nodeId];
    if (latestSlice) {
      summariesByNode = {
        ...summariesByNode,
        [nodeId]: {
          ...latestSlice,
          items: latestSlice.items.map((item) => (item.roomId === roomId ? restoreFields(item) : item)),
        },
      };
    }
    emit();
  };
}

export function applyRoomRoundSync(nodeId: string, res: RoomRoundResponse): void {
  applyRoomSummaryUpsert(nodeId, toSummary(res.room));
  const key = detailKey(nodeId, res.room.roomId);
  const cur = detailsByKey.get(key);
  if (!cur) return;
  const curById = new Map(cur.room.messages.map((m) => [m.messageId, m]));
  let merged = res.room.messages.map((m) => {
    const existing = curById.get(m.messageId);
    return existing && !isNewerOrEqualMsg(m, existing) ? existing : m;
  });
  for (const m of cur.room.messages) if (!merged.some((x) => x.messageId === m.messageId)) merged = [...merged, m];
  const activeStreams = { ...cur.activeStreams };
  for (const m of merged) {
    if (m.kind === "user" || !m.memberId) continue;
    const sk = streamKey(m.roundId, m.memberId);
    const stream = activeStreams[sk];
    // An async start returns the history, which may include a previous failed judge.
    if (stream?.kind === m.kind && (stream.attemptId ? m.messageId === stream.attemptId : !res.streaming)) delete activeStreams[sk];
  }
  bumpLiveMutation(key, "both");
  touchDetail(key, { ...cur, room: { ...res.room, messages: merged }, activeStreams, hydratedAt: Date.now() });
  emit();
}

/** An acknowledgement can arrive after a delta, including while the room is off screen.
 * Only fill missing placeholders. A stream already in the store owns its attempt ID and text. */
export function confirmRoomStart(nodeId: string, res: RoomRoundResponse, placeholders: ActiveRoomMemberStream[]): void {
  const current = detailsByKey.get(detailKey(nodeId, res.room.roomId));
  if (!current) return;
  const streams = { ...current.activeStreams };
  for (const stream of placeholders) {
    const key = streamKey(stream.roundId, stream.memberId);
    if (res.streaming) {
      if (!streams[key] && !current.room.messages.some(m =>
        m.roundId === stream.roundId && m.memberId === stream.memberId && m.kind === stream.kind
      )) streams[key] = stream;
    } else if (streams[key]?.kind === stream.kind && !streams[key].attemptId) {
      delete streams[key];
    }
  }
  applyRoomDetail(nodeId, { ...res.room, activeStreams: Object.values(streams) });
}

export function applyRoomRemoved(nodeId: string, roomId: string): void {
  const overlay = inFlightSummaryOverlayByNode.get(nodeId);
  if (overlay) {
    overlay.upserted.delete(roomId);
    overlay.removed.add(roomId);
  }
  const key = detailKey(nodeId, roomId);
  detailRequestGenByKey.set(key, (detailRequestGenByKey.get(key) ?? 0) + 1);
  liveMutationGenByKey.delete(key);
  liveRoomMetaGenByKey.delete(key);
  liveStreamGenByKey.delete(key);
  inFlightDetailByKey.delete(key);
  detailsByKey.delete(key);
  memberEdits.delete(key);
  const cur = summariesByNode[nodeId];
  if (cur) summariesByNode = { ...summariesByNode, [nodeId]: { ...cur, items: cur.items.filter((r) => r.roomId !== roomId) } };
  emit();
}

export async function refreshNodeRooms(nodeId: string, opts?: { force?: boolean; includeArchived?: boolean }): Promise<void> {
  const cur = summariesByNode[nodeId];
  if (!opts?.force && cur && !cur.error && cur.loadedAt > 0 && Date.now() - cur.loadedAt < ROOMS_STALE_MS) return;
  const inflight = inFlightSummaryByNode.get(nodeId);
  if (inflight) return inflight;
  if (!cur) {
    summariesByNode = { ...summariesByNode, [nodeId]: { items: [], loadedAt: 0, loading: true } };
    emit();
  }
  const overlay: InFlightSummaryOverlay = { upserted: new Map(), removed: new Set() };
  inFlightSummaryOverlayByNode.set(nodeId, overlay);
  let run!: Promise<void>;
  run = (async () => {
    try {
      const signal = timeoutSignal(ROOMS_REQUEST_TIMEOUT_MS);
      const items = await listRooms(nodeId, opts?.includeArchived ?? true, signal ? { signal } : undefined);
      if (inFlightSummaryOverlayByNode.get(nodeId) !== overlay) return;
      const mergedUpserts = [...overlay.upserted.values()].reverse();
      const mergedItems = [
        ...mergedUpserts,
        ...items.filter((r) => !overlay.removed.has(r.roomId) && !overlay.upserted.has(r.roomId)),
      ];
      summariesByNode = { ...summariesByNode, [nodeId]: { items: mergedItems, loadedAt: Date.now(), loading: false } };
    } catch (err) {
      if (inFlightSummaryOverlayByNode.get(nodeId) !== overlay) return;
      const latest = summariesByNode[nodeId];
      summariesByNode = {
        ...summariesByNode,
        [nodeId]: { items: latest?.items ?? [], loadedAt: latest?.loadedAt ?? 0, loading: false, error: err instanceof Error ? err.message : String(err) },
      };
    } finally {
      if (inFlightSummaryByNode.get(nodeId) === run) inFlightSummaryByNode.delete(nodeId);
      if (inFlightSummaryOverlayByNode.get(nodeId) === overlay) inFlightSummaryOverlayByNode.delete(nodeId);
      emit();
    }
  })();
  inFlightSummaryByNode.set(nodeId, run);
  return run;
}

export function refreshAllNodesRooms(nodeIds: readonly string[], opts?: { force?: boolean; includeArchived?: boolean }): void {
  const seen = new Set<string>();
  for (const id of nodeIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    void refreshNodeRooms(id, opts);
  }
}

export async function hydrateRoomDetail(
  nodeId: string,
  roomId: string,
  opts?: { force?: boolean; _reconcile?: boolean },
): Promise<DiscussionRoomDetailResponse | undefined> {
  const key = detailKey(nodeId, roomId);
  const existing = detailsByKey.get(key);
  if (existing) {
    touchDetail(key, existing);
    if (!opts?.force && !existing.error && Date.now() - existing.hydratedAt < ROOMS_STALE_MS) return toDetailResponse(existing);
  }
  const pending = inFlightDetailByKey.get(key);
  if (pending && !opts?.force) return pending.promise;
  const gen = (detailRequestGenByKey.get(key) ?? 0) + 1;
  detailRequestGenByKey.set(key, gen);
  const startLiveGen = liveMutationGenByKey.get(key) ?? 0;
  const startRoomMetaGen = liveRoomMetaGenByKey.get(key) ?? 0;
  const startStreamGen = liveStreamGenByKey.get(key) ?? 0;
  const task = (async () => {
    try {
      const signal = timeoutSignal(ROOMS_REQUEST_TIMEOUT_MS);
      const detail = await getRoom(nodeId, roomId, signal ? { signal } : undefined);
      if (detailRequestGenByKey.get(key) !== gen) {
        const active = inFlightDetailByKey.get(key);
        if (active && active.gen > gen) return active.promise;
        const latest = detailsByKey.get(key);
        return latest ? toDetailResponse(latest) : detail;
      }
      if (!detail || typeof detail !== "object" || !detail.roomId) {
        const latest = detailsByKey.get(key);
        return latest ? toDetailResponse(latest) : detail;
      }
      const currentLiveGen = liveMutationGenByKey.get(key) ?? 0;
      const mutatedDuringFetch = currentLiveGen !== startLiveGen;
      const hadCur = detailsByKey.has(key);
      const preserveRoomMeta = mutatedDuringFetch && (liveRoomMetaGenByKey.get(key) ?? 0) !== startRoomMetaGen;
      const preserveLiveStreams = mutatedDuringFetch && (liveStreamGenByKey.get(key) ?? 0) !== startStreamGen;
      let effectiveDetail = detail;
      if (!hadCur && preserveRoomMeta) {
        const fresherSummary = summariesByNode[nodeId]?.items.find((r) => r.roomId === roomId);
        if (fresherSummary) {
          effectiveDetail = {
            ...detail,
            title: fresherSummary.title,
            topic: fresherSummary.topic,
            mode: fresherSummary.mode,
            ...(fresherSummary.evalMode !== undefined ? { evalMode: fresherSummary.evalMode } : {}),
            ...(fresherSummary.stewardEnabled !== undefined ? { stewardEnabled: fresherSummary.stewardEnabled } : {}),
            ...(fresherSummary.stewardMemberId !== undefined ? { stewardMemberId: fresherSummary.stewardMemberId } : {}),
            ...(fresherSummary.targetProjectId !== undefined ? { targetProjectId: fresherSummary.targetProjectId } : {}),
            members: fresherSummary.members,
            archived: fresherSummary.archived,
            trimmedCount: Math.max(fresherSummary.trimmedCount ?? 0, detail.trimmedCount ?? 0),
            ...(fresherSummary.lastSeq !== undefined || detail.lastSeq !== undefined
              ? { lastSeq: Math.max(fresherSummary.lastSeq ?? 0, detail.lastSeq ?? 0) }
              : {}),
            updatedAt: fresherSummary.updatedAt >= detail.updatedAt ? fresherSummary.updatedAt : detail.updatedAt,
          };
        }
      }
      applyRoomDetail(nodeId, effectiveDetail, { preserveRoomMeta, preserveLiveStreams });
      const merged = detailsByKey.get(key);
      if (mutatedDuringFetch && !opts?._reconcile && merged) {
        const latestSummary = summariesByNode[nodeId]?.items.find((r) => r.roomId === roomId);
        const serverHasMoreMsgs = Boolean(
          latestSummary && latestSummary.messageCount > merged.room.messages.length,
        );
        const hasUnbackedStream = Object.values(merged.activeStreams).some(
          (s) =>
            isRunningStream(s) &&
            !s.roundId.startsWith("rnd_opt_") &&
            !merged.room.messages.some((m) => m.roundId === s.roundId),
        );
        if (!hadCur || serverHasMoreMsgs || hasUnbackedStream) {
          queueMicrotask(() => {
            if (inFlightDetailByKey.has(key)) return;
            void hydrateRoomDetail(nodeId, roomId, { force: true, _reconcile: true }).catch((err) => {
              console.warn("[roomsStore] post-live-mutation reconcile failed:", err);
            });
          });
        }
      }
      return merged ? toDetailResponse(merged) : detail;
    } catch (err) {
      if (opts?._reconcile) {
        const latest = detailsByKey.get(key);
        if (latest) return toDetailResponse(latest);
        throw err;
      }
      if (detailRequestGenByKey.get(key) !== gen) {
        const active = inFlightDetailByKey.get(key);
        if (active && active.gen > gen) return active.promise;
        const latest = detailsByKey.get(key);
        if (latest) return toDetailResponse(latest);
        throw err;
      }
      const latest = detailsByKey.get(key);
      if (latest) {
        touchDetail(key, { ...latest, loading: false, error: err instanceof Error ? err.message : String(err) });
        emit();
        return toDetailResponse(latest);
      }
      throw err;
    } finally {
      if (inFlightDetailByKey.get(key)?.gen === gen) {
        inFlightDetailByKey.delete(key);
      }
    }
  })();
  inFlightDetailByKey.set(key, { gen, promise: task });
  return task;
}

export function applyOptimisticRoundStart(
  nodeId: string,
  roomId: string,
  payload: { roundId: string; userMessage?: RoomMessage; activeStreams: ActiveRoomMemberStream[] },
): void {
  const key = detailKey(nodeId, roomId);
  const cur = detailsByKey.get(key);
  if (!cur) return;
  const messages = payload.userMessage ? upsertMsg(cur.room.messages, payload.userMessage) : cur.room.messages;
  const activeStreams = { ...cur.activeStreams };
  const lastSeqByStream = { ...cur.lastSeqByStream };
  for (const s of payload.activeStreams) {
    const sk = streamKey(s.roundId, s.memberId);
    activeStreams[sk] = s;
    lastSeqByStream[sk] = s.seq;
  }
  bumpLiveMutation(key, "stream");
  touchDetail(key, { ...cur, room: { ...cur.room, messages }, activeStreams, lastSeqByStream });
  emit();
}

export function rollbackOptimisticRound(
  nodeId: string, roomId: string, roundId: string, inserted?: readonly ActiveRoomMemberStream[],
): void {
  const key = detailKey(nodeId, roomId);
  const cur = detailsByKey.get(key);
  if (!cur) return;
  const activeStreams = { ...cur.activeStreams };
  const lastSeqByStream = { ...cur.lastSeqByStream };
  for (const [k, v] of Object.entries(activeStreams)) {
    if (v.roundId !== roundId || (inserted && !inserted.includes(v))) continue;
    delete activeStreams[k];
    delete lastSeqByStream[k];
  }
  const messages = cur.room.messages.filter(m => m.roundId !== roundId || !m.messageId.startsWith("msg_opt_"));
  touchDetail(key, { ...cur, room: { ...cur.room, messages }, activeStreams, lastSeqByStream });
  emit();
  // A successful POST installs its real streams synchronously after removing the placeholders.
  queueMicrotask(() => void saveRoomMembers(nodeId, roomId));
}

function handleRoomUpdated(nodeId: string, event: RoomUpdatedWsEvent): void {
  if (event.action === "deleted") {
    applyRoomRemoved(nodeId, event.roomId);
    const selected = getSelectedRoomSnapshot();
    if (selected?.nodeId === nodeId && selected.roomId === event.roomId) clearDiscussionRoom();
    return;
  }
  if (event.summary) applyRoomSummaryUpsert(nodeId, event.summary);
  const key = detailKey(nodeId, event.roomId);
  bumpLiveMutation(key, event.action === "round-settled" ? "both" : "meta");
  const cur = detailsByKey.get(key);
  if (!cur) {
    if (
      inFlightDetailByKey.has(key) &&
      (event.action === "blind-revealed" ||
        event.action === "seat-stopped" ||
        event.action === "conclusion-exported" ||
        event.action === "round-settled")
    ) {
      void hydrateRoomDetail(nodeId, event.roomId, { force: true }).catch((err) => {
        console.warn("[roomsStore] in-flight room hydrate refresh failed:", err);
      });
    }
    if (event.action === "round-settled") void saveRoomMembers(nodeId, event.roomId);
    return;
  }
  const nextRoom = event.summary
    ? {
        ...cur.room,
        title: event.summary.title,
        topic: event.summary.topic,
        mode: event.summary.mode,
        ...(event.summary.evalMode !== undefined ? { evalMode: event.summary.evalMode } : {}),
        ...(event.summary.stewardEnabled !== undefined ? { stewardEnabled: event.summary.stewardEnabled } : {}),
        ...(event.summary.stewardMemberId !== undefined ? { stewardMemberId: event.summary.stewardMemberId } : {}),
        ...(event.summary.targetProjectId !== undefined ? { targetProjectId: event.summary.targetProjectId } : {}),
        ...(event.summary.lastSeq !== undefined ? { lastSeq: event.summary.lastSeq } : {}),
        members: event.summary.members,
        archived: event.summary.archived,
        trimmedCount: event.summary.trimmedCount,
        updatedAt: event.summary.updatedAt,
      }
    : cur.room;
  if (event.action === "blind-revealed" || event.action === "seat-stopped" || event.action === "conclusion-exported") {
    const adjustedRoom =
      event.action === "blind-revealed" && event.roundId && nextRoom.unrevealedRoundIds?.includes(event.roundId)
        ? { ...nextRoom, unrevealedRoundIds: nextRoom.unrevealedRoundIds.filter((id) => id !== event.roundId) }
        : nextRoom;
    touchDetail(key, { ...cur, room: adjustedRoom });
    emit();
    void hydrateRoomDetail(nodeId, event.roomId, { force: true }).catch((err) => {
      console.warn("[roomsStore] background room hydrate failed:", err);
    });
    return;
  }
  if (event.action === "round-settled") {
    let removedResidual = false;
    const activeStreams: Record<string, ActiveRoomMemberStream> = {};
    for (const [k, v] of Object.entries(cur.activeStreams)) {
      if (event.roundId && v.roundId === event.roundId) removedResidual = true;
      else activeStreams[k] = v;
    }
    touchDetail(key, { ...cur, room: nextRoom, activeStreams });
    emit();
    if (removedResidual || Boolean(event.summary && event.summary.messageCount > nextRoom.messages.length)) {
      void hydrateRoomDetail(nodeId, event.roomId, { force: true })
        .catch((err) => {
          console.warn("[roomsStore] post-settle room hydrate failed:", err);
        })
        .finally(() => saveRoomMembers(nodeId, event.roomId));
    } else void saveRoomMembers(nodeId, event.roomId);
    return;
  }
  if (nextRoom !== cur.room) { touchDetail(key, { ...cur, room: nextRoom }); emit(); }
}

export function applyWsEvent(nodeId: string, event: RoomUpdatedWsEvent | RoomStreamWsEvent, _cursor?: number): void {
  if (event.type === "room-updated") { handleRoomUpdated(nodeId, event); return; }
  const key = detailKey(nodeId, event.roomId);
  const cur = detailsByKey.get(key);
  if (!cur) {
    if (inFlightDetailByKey.has(key)) bumpLiveMutation(key, "stream");
    return;
  }
  const settled = cur.room.messages.some(m => event.attemptId
    ? m.messageId === event.attemptId
    : m.kind !== "user" && m.roundId === event.roundId && m.memberId === event.memberId && m.kind === event.kind);
  if (settled) return;
  const sk = streamKey(event.roundId, event.memberId);
  const active = cur.activeStreams[sk];
  if (active?.attemptId && event.attemptId !== active.attemptId && !(event.attemptId && event.phase === "started")) return;
  const lastSeq = event.attemptId !== active?.attemptId || (event.phase === "started" && !active)
    ? undefined : cur.lastSeqByStream[sk];
  if (lastSeq !== undefined && event.seq <= lastSeq) return;
  const member = cur.room.members.find((m) => m.memberId === event.memberId);
  const meta = {
    attemptId: event.attemptId,
    roundId: event.roundId,
    memberId: event.memberId,
    memberLabel: event.memberLabel ?? member?.label ?? (event.memberId === "__steward__" ? "AI 大管家" : event.memberId),
    kind: event.kind,
    entryId: event.entryId ?? member?.entryId ?? "unknown",
    modelId: event.modelId ?? member?.modelId,
    effort: event.effort ?? member?.effort,
    ...(event.account !== undefined ? { account: event.account } : {}),
    ...(event.masked !== undefined ? { masked: event.masked } : {}),
  };
  if (event.phase === "started") {
    const started: ActiveRoomMemberStream = { ...meta, phase: "started", content: "", seq: event.seq, startedAt: new Date().toISOString() };
    bumpLiveMutation(key, "stream");
    touchDetail(key, { ...cur, activeStreams: { ...cur.activeStreams, [sk]: started }, lastSeqByStream: { ...cur.lastSeqByStream, [sk]: event.seq } });
    emit();
    return;
  }
  if (event.phase === "delta") {
    const prev = cur.activeStreams[sk];
    if ((lastSeq !== undefined && event.seq > lastSeq + 1) || (!prev && event.seq > 0)) {
      void hydrateRoomDetail(nodeId, event.roomId, { force: true }).catch((err) => {
        console.warn("[roomsStore] stream gap hydrate failed:", err);
      });
      return;
    }
    const base: ActiveRoomMemberStream = prev ?? { ...meta, phase: "delta", content: "", seq: event.seq, startedAt: new Date().toISOString() };
    const nextMasked = event.masked ?? base.masked;
    const nextContent = nextMasked ? "" : base.content + (event.delta ?? "");
    bumpLiveMutation(key, "stream");
    touchDetail(key, {
      ...cur,
      activeStreams: {
        ...cur.activeStreams,
        [sk]: {
          ...base,
          ...(event.account !== undefined ? { account: event.account } : {}),
          ...(nextMasked !== undefined ? { masked: nextMasked } : {}),
          phase: "delta",
          content: nextContent,
          seq: event.seq,
        },
      },
      lastSeqByStream: { ...cur.lastSeqByStream, [sk]: event.seq },
    });
    emit();
    return;
  }
  if (event.phase === "done" && event.masked && !event.message) {
    const prev = cur.activeStreams[sk];
    const doneMasked: ActiveRoomMemberStream = {
      ...(prev ?? meta),
      phase: "done",
      content: "",
      masked: true,
      seq: event.seq,
      startedAt: prev?.startedAt ?? new Date().toISOString(),
    };
    bumpLiveMutation(key, "stream");
    touchDetail(key, {
      ...cur,
      activeStreams: { ...cur.activeStreams, [sk]: doneMasked },
      lastSeqByStream: { ...cur.lastSeqByStream, [sk]: event.seq },
    });
    emit();
    return;
  }
  const nextMessages = event.message ? upsertMsg(cur.room.messages, event.message) : cur.room.messages;
  const activeStreams = { ...cur.activeStreams };
  delete activeStreams[sk];
  bumpLiveMutation(key, "both");
  touchDetail(key, { ...cur, room: { ...cur.room, messages: nextMessages }, activeStreams, lastSeqByStream: { ...cur.lastSeqByStream, [sk]: event.seq } });
  emit();
  if (event.kind === "steward_summary" && event.phase === "error" && !event.message) {
    toast.error(
      event.error
        ? `AI 大管家重新总结失败（已保留原总结）：${event.error}`
        : "AI 大管家重新总结失败，已保留原总结",
    );
  }
}

export async function onNodeReconnected(nodeId: string): Promise<void> {
  const selected = getSelectedRoomSnapshot();
  const tasks: Promise<unknown>[] = [refreshNodeRooms(nodeId, { force: true, includeArchived: true })];
  const refresh = new Set<string>();
  if (selected?.nodeId === nodeId) refresh.add(selected.roomId);
  for (const edit of memberEdits.values()) if (edit.nodeId === nodeId && !edit.saving) refresh.add(edit.roomId);
  for (const roomId of refresh) tasks.push(hydrateRoomDetail(nodeId, roomId, { force: true }));
  await Promise.allSettled(tasks);
}

export function resetRoomsStoreForTests(): void {
  summariesByNode = {};
  detailsByKey.clear();
  memberEdits.clear();
  inFlightSummaryByNode.clear();
  inFlightSummaryOverlayByNode.clear();
  detailRequestGenByKey.clear();
  liveMutationGenByKey.clear();
  liveRoomMetaGenByKey.clear();
  liveStreamGenByKey.clear();
  inFlightDetailByKey.clear();
  emit();
}

// Late-bind into the chat socket pipeline (see roomsWsBridge: avoids a workbenchStore import cycle)
// and into roomsClient HTTP mutations (see roomsStoreBridge: avoids a roomsClient <-> roomsStore cycle).
registerRoomsWsHooks({ applyWsEvent, onNodeReconnected });
registerRoomsStoreMutators({
  applyRoomDetail,
  applyRoomRemoved,
  applyRoomRoundSync,
  applyRoomSummaryUpsert,
});
