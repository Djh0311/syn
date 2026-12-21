import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import type {
  ActiveRoomMemberStream, DiscussionRoom, DiscussionRoomDetailResponse, DiscussionRoomSummary,
  RoomApprovalRecord, RoomConclusionExportReceipt, RoomDispatchStatus,
  RoomMember, RoomMessage, RoomRoundResponse, RoomStreamWsEvent, RoomUpdatedWsEvent,
} from "../../shared/contracts/rooms";
import { registerRoomsWsHooks } from "./roomsWsBridge";
import { registerRoomsStoreMutators } from "./roomsStoreBridge";
import { hydrateRoomDraftFromRemote } from "./roomDraft";
import { clearDiscussionRoom, getRoom, getSelectedRoomSnapshot, listRooms, updateRoom } from "./roomsClient";

export const ROOMS_STALE_MS = 30_000;
export const ROOMS_REQUEST_TIMEOUT_MS = 4_000;
export const MAX_ROOM_DETAIL_CACHE = 24;

export interface RoomUiViewState {
  scrollTop?: number;
  expandedMemberId?: string | null;
  highlightedRoundId?: string | null;
  viewMode?: "blind" | "mention";
  layoutMode?: "chat" | "grid";
  submitting?: boolean;
  judgingRound?: string | null;
}
const EMPTY_UI_VIEW_STATE: RoomUiViewState = Object.freeze({});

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
const uiViewByKey = new Map<string, RoomUiViewState>();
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

function touchUiView(key: string, state: RoomUiViewState): void {
  uiViewByKey.delete(key);
  uiViewByKey.set(key, state);
  while (uiViewByKey.size > MAX_ROOM_DETAIL_CACHE) {
    const oldest = uiViewByKey.keys().next().value;
    if (oldest === undefined) break;
    uiViewByKey.delete(oldest);
  }
}

export function getRoomUiViewState(nodeId: string, roomId: string): RoomUiViewState {
  const key = detailKey(nodeId, roomId);
  return uiViewByKey.get(key) ?? EMPTY_UI_VIEW_STATE;
}

export function patchRoomUiViewState(nodeId: string, roomId: string, patch: Partial<RoomUiViewState>): void {
  const key = detailKey(nodeId, roomId);
  touchUiView(key, { ...(uiViewByKey.get(key) ?? EMPTY_UI_VIEW_STATE), ...patch });
  emit();
}

export function setRoomScrollTop(nodeId: string, roomId: string, scrollTop: number): void {
  const key = detailKey(nodeId, roomId);
  touchUiView(key, { ...(uiViewByKey.get(key) ?? EMPTY_UI_VIEW_STATE), scrollTop });
}

export function useRoomUiViewState(nodeId: string, roomId: string): RoomUiViewState {
  const key = detailKey(nodeId, roomId);
  return useSyncExternalStore(subscribe, () => uiViewByKey.get(key) ?? EMPTY_UI_VIEW_STATE, () => EMPTY_UI_VIEW_STATE);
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
    archived: room.archived, messageCount: room.messages.length,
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

function dispatchStatusPriority(status?: RoomDispatchStatus): number {
  switch (status) {
    case "completed": return 5;
    case "failed": return 5;
    case "running": return 4;
    case "accepted": return 3;
    case "queued": return 2;
    case "unverified": return 1;
    case "not_dispatched": return 0;
    default: return 0;
  }
}

function receiptFreshnessTs(receipt: RoomConclusionExportReceipt): string {
  let latest = receipt.exportedAt ?? "";
  if (receipt.dispatchUpdatedAt && receipt.dispatchUpdatedAt > latest) latest = receipt.dispatchUpdatedAt;
  if (receipt.dispatchCompletedAt && receipt.dispatchCompletedAt > latest) latest = receipt.dispatchCompletedAt;
  return latest;
}

function pickNewerExportReceipt(
  existing: RoomConclusionExportReceipt,
  incoming: RoomConclusionExportReceipt,
): RoomConclusionExportReceipt {
  const existingTs = receiptFreshnessTs(existing);
  const incomingTs = receiptFreshnessTs(incoming);
  if (existing.dispatchId && incoming.dispatchId && existing.dispatchId !== incoming.dispatchId) {
    return incomingTs >= existingTs ? incoming : existing;
  }
  const existingPrio = dispatchStatusPriority(existing.dispatchStatus);
  const incomingPrio = dispatchStatusPriority(incoming.dispatchStatus);
  if (incomingPrio !== existingPrio) {
    return incomingPrio > existingPrio ? incoming : existing;
  }
  return incomingTs >= existingTs ? incoming : existing;
}

function mergeExportReceipts(
  existing?: readonly RoomConclusionExportReceipt[],
  incoming?: readonly RoomConclusionExportReceipt[],
): RoomConclusionExportReceipt[] | undefined {
  if (existing === undefined && incoming === undefined) return undefined;
  const byId = new Map<string, RoomConclusionExportReceipt>();
  for (const item of existing ?? []) byId.set(item.exportId, item);
  for (const item of incoming ?? []) {
    const prev = byId.get(item.exportId);
    byId.set(item.exportId, prev ? pickNewerExportReceipt(prev, item) : item);
  }
  return [...byId.values()];
}

function mergeApprovals(
  existing?: readonly RoomApprovalRecord[],
  incoming?: readonly RoomApprovalRecord[],
): RoomApprovalRecord[] | undefined {
  if (existing === undefined && incoming === undefined) return undefined;
  const byId = new Map<string, RoomApprovalRecord>();
  for (const item of existing ?? []) byId.set(item.approvalId, item);
  for (const item of incoming ?? []) {
    const prev = byId.get(item.approvalId);
    byId.set(item.approvalId, prev && prev.approvedAt > item.approvedAt ? prev : item);
  }
  return [...byId.values()];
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
  clearedStreamKeys?: ReadonlySet<string>;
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
      if (opts?.clearedStreamKeys?.has(sk)) continue;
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
        ...(cur.room.lastSeq !== undefined || incomingRoom.lastSeq !== undefined
          ? { lastSeq: Math.max(cur.room.lastSeq ?? 0, incomingRoom.lastSeq ?? 0) }
          : {}),
        updatedAt:
          cur.room.updatedAt >= incomingRoom.updatedAt ? cur.room.updatedAt : incomingRoom.updatedAt,
      }
    : incomingRoom;
  const nextUnrevealed = baseRoom.unrevealedRoundIds?.filter((roundId) => !revealedRoundIds.has(roundId));
  const mergedExports = mergeExportReceipts(cur?.room.exports, incomingRoom.exports);
  const mergedApprovals = mergeApprovals(cur?.room.approvals, incomingRoom.approvals);
  const preserveNonRegressive = Boolean(cur && (isStaleDetail || preserveLiveMutations));
  const nextLastSeq =
    preserveNonRegressive && cur && (cur.room.lastSeq !== undefined || incomingRoom.lastSeq !== undefined)
      ? Math.max(cur.room.lastSeq ?? 0, incomingRoom.lastSeq ?? 0)
      : baseRoom.lastSeq;
  const nextUpdatedAt =
    preserveNonRegressive && cur && cur.room.updatedAt >= baseRoom.updatedAt
      ? cur.room.updatedAt
      : baseRoom.updatedAt;
  const nextRoom: DiscussionRoom = {
    ...baseRoom,
    ...(nextLastSeq !== undefined ? { lastSeq: nextLastSeq } : {}),
    updatedAt: nextUpdatedAt,
    ...(mergedExports !== undefined ? { exports: mergedExports } : {}),
    ...(mergedApprovals !== undefined ? { approvals: mergedApprovals } : {}),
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
  const key = detailKey(nodeId, room.roomId);
  const existing = detailsByKey.get(key);
  let effectiveRoom: DiscussionRoom | undefined;
  if (existing && !("messageCount" in room)) {
    const isStaleBySeq = Boolean(
      typeof existing.room.lastSeq === "number" &&
        typeof room.lastSeq === "number" &&
        room.lastSeq < existing.room.lastSeq,
    );
    const isStaleByTime = Boolean(
      existing.room.updatedAt &&
        room.updatedAt &&
        room.updatedAt < existing.room.updatedAt &&
        (typeof existing.room.lastSeq !== "number" ||
          typeof room.lastSeq !== "number" ||
          room.lastSeq <= existing.room.lastSeq),
    );
    const isStaleByMessages = Boolean(
      room.messages.length < existing.room.messages.length &&
        (typeof existing.room.lastSeq !== "number" ||
          typeof room.lastSeq !== "number" ||
          room.lastSeq <= existing.room.lastSeq),
    );
    const isStaleRoom = isStaleBySeq || isStaleByTime || isStaleByMessages;
    const existingById = new Map(existing.room.messages.map((m) => [m.messageId, m]));
    const mergedMessages = room.messages.map((m) => {
      const prevMsg = existingById.get(m.messageId);
      return prevMsg && !isNewerOrEqualMsg(m, prevMsg) ? prevMsg : m;
    });
    const seenMessageIds = new Set(mergedMessages.map((m) => m.messageId));
    for (const m of existing.room.messages) {
      if (seenMessageIds.has(m.messageId)) continue;
      if (m.messageId.startsWith("msg_opt_")) {
        const hasLiveOptStream = Object.values(existing.activeStreams).some(
          (s) => s.roundId === m.roundId && isRunningStream(s),
        );
        if (!hasLiveOptStream) continue;
      }
      seenMessageIds.add(m.messageId);
      mergedMessages.push(m);
    }
    const revealedRoundIds = new Set<string>();
    for (const m of mergedMessages) {
      if (m.kind === "blind_reveal") revealedRoundIds.add(m.roundId);
    }
    const mergedExports = mergeExportReceipts(existing.room.exports, room.exports);
    const mergedApprovals = mergeApprovals(existing.room.approvals, room.approvals);
    const baseRoom: DiscussionRoom = isStaleRoom
      ? {
          ...existing.room,
          ...(existing.room.draft === undefined && room.draft !== undefined ? { draft: room.draft } : {}),
          ...(existing.room.roomMemoryUpdatedAt === undefined && room.roomMemoryUpdatedAt !== undefined
            ? { roomMemoryUpdatedAt: room.roomMemoryUpdatedAt }
            : {}),
        }
      : room;
    const nextUnrevealed = baseRoom.unrevealedRoundIds?.filter((roundId) => !revealedRoundIds.has(roundId));
    effectiveRoom = {
      ...baseRoom,
      ...(existing.room.lastSeq !== undefined || room.lastSeq !== undefined
        ? { lastSeq: Math.max(existing.room.lastSeq ?? 0, room.lastSeq ?? 0) }
        : {}),
      updatedAt: existing.room.updatedAt >= room.updatedAt ? existing.room.updatedAt : room.updatedAt,
      ...(mergedExports !== undefined ? { exports: mergedExports } : {}),
      ...(mergedApprovals !== undefined ? { approvals: mergedApprovals } : {}),
      ...(baseRoom.unrevealedRoundIds !== undefined ? { unrevealedRoundIds: nextUnrevealed } : {}),
      messages: mergedMessages,
    };
  }
  const incomingSummary = toSummary(effectiveRoom ?? room);
  const prev = summariesByNode[nodeId]?.items ?? [];
  const prevSummary = prev.find((r) => r.roomId === incomingSummary.roomId);
  const isStaleSummary = Boolean(
    prevSummary &&
      ((typeof prevSummary.lastSeq === "number" &&
        typeof incomingSummary.lastSeq === "number" &&
        incomingSummary.lastSeq < prevSummary.lastSeq) ||
        (prevSummary.updatedAt &&
          incomingSummary.updatedAt &&
          incomingSummary.updatedAt < prevSummary.updatedAt &&
          (typeof prevSummary.lastSeq !== "number" ||
            typeof incomingSummary.lastSeq !== "number" ||
            incomingSummary.lastSeq <= prevSummary.lastSeq))),
  );
  const summary: DiscussionRoomSummary = isStaleSummary && prevSummary
    ? {
        ...prevSummary,
        messageCount: Math.max(prevSummary.messageCount, incomingSummary.messageCount),
        ...(prevSummary.lastSeq !== undefined || incomingSummary.lastSeq !== undefined
          ? { lastSeq: Math.max(prevSummary.lastSeq ?? 0, incomingSummary.lastSeq ?? 0) }
          : {}),
        updatedAt: prevSummary.updatedAt >= incomingSummary.updatedAt ? prevSummary.updatedAt : incomingSummary.updatedAt,
      }
    : incomingSummary;
  const overlay = inFlightSummaryOverlayByNode.get(nodeId);
  if (overlay) {
    overlay.removed.delete(summary.roomId);
    overlay.upserted.delete(summary.roomId);
    overlay.upserted.set(summary.roomId, summary);
  }
  summariesByNode = { ...summariesByNode, [nodeId]: { items: [summary, ...prev.filter((r) => r.roomId !== summary.roomId)], loadedAt: Date.now(), loading: false } };
  if (existing && effectiveRoom) {
    bumpLiveMutation(key, "meta");
    touchDetail(key, { ...existing, room: effectiveRoom, hydratedAt: Date.now(), loading: false });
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
  const key = detailKey(nodeId, res.room.roomId);
  const cur = detailsByKey.get(key);
  if (!cur) {
    applyRoomSummaryUpsert(nodeId, toSummary(res.room));
    return;
  }
  const isStaleBySeq = Boolean(
    typeof cur.room.lastSeq === "number" &&
      typeof res.room.lastSeq === "number" &&
      res.room.lastSeq < cur.room.lastSeq,
  );
  const isStaleByTime = Boolean(
    cur.room.updatedAt &&
      res.room.updatedAt &&
      res.room.updatedAt < cur.room.updatedAt &&
      (typeof cur.room.lastSeq !== "number" ||
        typeof res.room.lastSeq !== "number" ||
        res.room.lastSeq <= cur.room.lastSeq),
  );
  const isStaleByMessages = Boolean(
    res.room.messages.length < cur.room.messages.length &&
      (typeof cur.room.lastSeq !== "number" ||
        typeof res.room.lastSeq !== "number" ||
        res.room.lastSeq <= cur.room.lastSeq),
  );
  const isStaleRound = isStaleBySeq || isStaleByTime || isStaleByMessages;
  const curById = new Map(cur.room.messages.map((m) => [m.messageId, m]));
  const merged: RoomMessage[] = res.room.messages.map((m) => {
    const existing = curById.get(m.messageId);
    return existing && !isNewerOrEqualMsg(m, existing) ? existing : m;
  });
  const seenMessageIds = new Set(merged.map((m) => m.messageId));
  for (const m of cur.room.messages) {
    if (seenMessageIds.has(m.messageId)) continue;
    if (m.messageId.startsWith("msg_opt_")) {
      const hasLiveOptStream = Object.values(cur.activeStreams).some(
        (s) => s.roundId === m.roundId && isRunningStream(s),
      );
      if (!hasLiveOptStream) continue;
    }
    seenMessageIds.add(m.messageId);
    merged.push(m);
  }
  const revealedRoundIds = new Set<string>();
  for (const m of merged) {
    if (m.kind === "blind_reveal") revealedRoundIds.add(m.roundId);
  }
  const activeStreams = { ...cur.activeStreams };
  for (const m of merged) {
    if (m.kind === "user" || !m.memberId) continue;
    const sk = streamKey(m.roundId, m.memberId);
    const stream = activeStreams[sk];
    // An async start returns the history, which may include a previous failed judge.
    if (stream?.kind === m.kind && (stream.attemptId ? m.messageId === stream.attemptId : !res.streaming)) delete activeStreams[sk];
  }
  const mergedExports = mergeExportReceipts(cur.room.exports, res.room.exports);
  const mergedApprovals = mergeApprovals(cur.room.approvals, res.room.approvals);
  const baseRoom: DiscussionRoom = isStaleRound
    ? {
        ...cur.room,
        ...(cur.room.draft === undefined && res.room.draft !== undefined ? { draft: res.room.draft } : {}),
        ...(cur.room.roomMemoryUpdatedAt === undefined && res.room.roomMemoryUpdatedAt !== undefined
          ? { roomMemoryUpdatedAt: res.room.roomMemoryUpdatedAt }
          : {}),
      }
    : res.room;
  const nextUnrevealed = baseRoom.unrevealedRoundIds?.filter((roundId) => !revealedRoundIds.has(roundId));
  const nextRoom: DiscussionRoom = {
    ...baseRoom,
    ...(cur.room.lastSeq !== undefined || res.room.lastSeq !== undefined
      ? { lastSeq: Math.max(cur.room.lastSeq ?? 0, res.room.lastSeq ?? 0) }
      : {}),
    updatedAt: cur.room.updatedAt >= res.room.updatedAt ? cur.room.updatedAt : res.room.updatedAt,
    ...(mergedExports !== undefined ? { exports: mergedExports } : {}),
    ...(mergedApprovals !== undefined ? { approvals: mergedApprovals } : {}),
    ...(baseRoom.unrevealedRoundIds !== undefined ? { unrevealedRoundIds: nextUnrevealed } : {}),
    messages: merged,
  };
  bumpLiveMutation(key, "both");
  touchDetail(key, {
    ...cur,
    room: nextRoom,
    activeStreams,
    hydratedAt: Date.now(),
  });
  applyRoomSummaryUpsert(nodeId, toSummary(nextRoom));
}

/** An acknowledgement can arrive after a delta, including while the room is off screen.
 * Only fill missing placeholders. A stream already in the store owns its attempt ID and text. */
export function confirmRoomStart(nodeId: string, res: RoomRoundResponse, placeholders: ActiveRoomMemberStream[]): void {
  const current = detailsByKey.get(detailKey(nodeId, res.room.roomId));
  if (!current) return;
  const streams = { ...current.activeStreams };
  const clearedStreamKeys = new Set<string>();
  for (const stream of placeholders) {
    const key = streamKey(stream.roundId, stream.memberId);
    if (res.streaming) {
      if (!streams[key] && !current.room.messages.some(m =>
        m.roundId === stream.roundId && m.memberId === stream.memberId && m.kind === stream.kind
      )) streams[key] = stream;
    } else if (streams[key]?.kind === stream.kind && !streams[key].attemptId) {
      delete streams[key];
      clearedStreamKeys.add(key);
    }
  }
  applyRoomDetail(nodeId, { ...res.room, activeStreams: Object.values(streams) }, { preserveLiveStreams: true, clearedStreamKeys });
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
  const nextLastSeq =
    typeof event.message?.seq === "number"
      ? Math.max(cur.room.lastSeq ?? 0, event.message.seq)
      : cur.room.lastSeq;
  const activeStreams = { ...cur.activeStreams };
  delete activeStreams[sk];
  bumpLiveMutation(key, "both");
  touchDetail(key, {
    ...cur,
    room: {
      ...cur.room,
      ...(nextLastSeq !== undefined ? { lastSeq: nextLastSeq } : {}),
      messages: nextMessages,
    },
    activeStreams,
    lastSeqByStream: { ...cur.lastSeqByStream, [sk]: event.seq },
  });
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
  uiViewByKey.clear();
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
