import { z } from "zod";
import { useSyncExternalStore } from "react";
import {
  DeleteRoomResponseSchema,
  DiscussionRoomDetailResponseSchema,
  DiscussionRoomSchema,
  ExportRoomConclusionResponseSchema,
  RoomDraftPayloadSchema,
  RoomListResponseSchema,
  RoomRoundResponseSchema,
  type ApproveRoomConclusionRequest,
  type BlindRoundRequest,
  type CreateRoomRequest,
  type DeleteRoomResponse,
  type DiscussionRoom,
  type DiscussionRoomDetailResponse,
  type DiscussionRoomSummary,
  type ExportRoomConclusionRequest,
  type ExportRoomConclusionResponse,
  type JudgeRoundRequest,
  type MentionRoundRequest,
  type RetryRoomRequest,
  type RoomDraftPayload,
  type RoomMode,
  type RoomRoundResponse,
  type StopRoomSeatRequest,
  type SummarizeRoomRoundRequest,
  type SwitchRoomMemberAccountRequest,
  type UpdateRoomRequest,
} from "../../shared/contracts/rooms";
import { isPlainObject, readPersisted, usePersistedState, writePersisted } from "./persistedState";
import {
  notifyRoomDetailApplied,
  notifyRoomRemoved,
  notifyRoomRoundSync,
  notifyRoomSummaryUpsert,
} from "./roomsStoreBridge";
import { getNodeApiClient } from "./apiClient";

export const ROOMS_SELECTED_KEY = "syn-ui:rooms-selected";
export const ROOMS_VIEW_MODE_KEY = "syn-ui:rooms-view-mode";
export const ROOMS_LAYOUT_MODE_KEY = "syn-ui:rooms-layout-mode";

export type RoomLayoutMode = "chat" | "grid";
export function isRoomLayoutMode(value: unknown): value is RoomLayoutMode {
  return value === "chat" || value === "grid";
}

export type SelectedRoom = { nodeId: string; roomId: string };

function isSelectedRoom(value: unknown): value is SelectedRoom {
  return (
    isPlainObject(value) &&
    typeof value.nodeId === "string" &&
    value.nodeId.trim().length > 0 &&
    typeof value.roomId === "string" &&
    value.roomId.trim().length > 0
  );
}

export function isRoomMode(value: unknown): value is RoomMode {
  return value === "blind" || value === "mention";
}

const listeners = new Set<() => void>();
let roomsRevision = 0;
let cachedRaw: string | null | undefined;
let cachedSelected: SelectedRoom | null = null;
export interface RoomFocusTarget { nodeId: string; roomId: string; roundId: string; seq: number }
let roomFocusTarget: RoomFocusTarget | null = null;

function readRawSelected(): string | null {
  try {
    return globalThis.localStorage?.getItem(ROOMS_SELECTED_KEY) ?? null;
  } catch {
    return null;
  }
}

function getSelectedSnapshot(): SelectedRoom | null {
  const raw = readRawSelected();
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedSelected = raw === null ? null : readPersisted<SelectedRoom | null>(ROOMS_SELECTED_KEY, null, (v): v is SelectedRoom | null => v === null || isSelectedRoom(v));
  }
  return cachedSelected;
}

function emitChange(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSelectedRoomSnapshot(): SelectedRoom | null {
  return getSelectedSnapshot();
}

export function selectDiscussionRoom(selection: SelectedRoom & { roundId?: string }): void {
  cachedSelected = { nodeId: selection.nodeId, roomId: selection.roomId };
  writePersisted(ROOMS_SELECTED_KEY, cachedSelected);
  cachedRaw = readRawSelected();
  roomFocusTarget = selection.roundId
    ? { nodeId: selection.nodeId, roomId: selection.roomId, roundId: selection.roundId, seq: Date.now() }
    : null;
  emitChange();
}

export function clearDiscussionRoom(): void {
  if (cachedSelected === null && readRawSelected() === null && roomFocusTarget === null) return;
  cachedSelected = null;
  roomFocusTarget = null;
  writePersisted(ROOMS_SELECTED_KEY, undefined);
  cachedRaw = readRawSelected();
  emitChange();
}

export function useRoomFocusTarget(): RoomFocusTarget | null {
  return useSyncExternalStore(subscribe, () => roomFocusTarget, () => null);
}

export function clearRoomFocusTarget(): void {
  if (!roomFocusTarget) return;
  roomFocusTarget = null;
  emitChange();
}

export function parseRoomDeepLink(raw?: string): { roomId: string; roundId?: string } | null {
  if (!raw) return null;
  const match = /(?:^|syn:\/\/\/?|#\/?)rooms\/([a-zA-Z0-9_-]+)(?:\?([^\s#]+))?/i.exec(raw.trim());
  if (!match?.[1]) return null;
  const round = match[2] ? new URLSearchParams(match[2]).get("round")?.trim() || undefined : undefined;
  return { roomId: match[1], ...(round ? { roundId: round } : {}) };
}

export function useSelectedRoom(): SelectedRoom | null {
  return useSyncExternalStore(subscribe, getSelectedSnapshot, () => null);
}

export function notifyRoomsChanged(): void {
  roomsRevision += 1;
  emitChange();
}

export function useRoomsRevision(): number {
  return useSyncExternalStore(subscribe, () => roomsRevision, () => 0);
}

export function usePersistedRoomViewMode(nodeId: string, roomId: string, roomMode?: RoomMode) {
  // Changing this choice changes recipients, even if the draft text is unchanged.
  const key = ROOMS_VIEW_MODE_KEY + ":" + JSON.stringify([nodeId, roomId]);
  const [local, setLocal] = usePersistedState<RoomMode | undefined>(key, undefined, isRoomMode);
  const mode = local ?? roomMode ?? readPersisted<RoomMode>(ROOMS_VIEW_MODE_KEY, "blind", isRoomMode);
  return [mode, (next: RoomMode) => {
    setLocal(next);
    writePersisted(ROOMS_VIEW_MODE_KEY, next); // Older clients still read the global preference.
  }] as const;
}

export function usePersistedRoomLayoutMode(defaultMode: RoomLayoutMode = "chat") {
  return usePersistedState<RoomLayoutMode>(ROOMS_LAYOUT_MODE_KEY, defaultMode, isRoomLayoutMode);
}

export async function listRooms(
  nodeId: string,
  includeArchived = false,
  options?: { signal?: AbortSignal },
): Promise<DiscussionRoomSummary[]> {
  const query = includeArchived ? "?includeArchived=1" : "";
  const res = await getNodeApiClient(nodeId).request(
    `/api/rooms${query}`,
    RoomListResponseSchema,
    options?.signal ? { signal: options.signal } : undefined,
  );
  return res.rooms;
}

export async function getRoom(
  nodeId: string,
  roomId: string,
  options?: { signal?: AbortSignal },
): Promise<DiscussionRoomDetailResponse> {
  return getNodeApiClient(nodeId).request(
    `/api/rooms/${encodeURIComponent(roomId)}`,
    DiscussionRoomDetailResponseSchema,
    options?.signal ? { signal: options.signal } : undefined,
  );
}

export async function createRoom(
  nodeId: string,
  input: CreateRoomRequest,
): Promise<DiscussionRoom> {
  const room = await getNodeApiClient(nodeId).request("/api/rooms", DiscussionRoomSchema, {
    method: "POST",
    body: JSON.stringify(input),
  });
  notifyRoomSummaryUpsert(nodeId, room);
  notifyRoomDetailApplied(nodeId, room);
  notifyRoomsChanged();
  return room;
}

export async function updateRoom(
  nodeId: string,
  roomId: string,
  patch: UpdateRoomRequest,
): Promise<DiscussionRoom> {
  const room = await getNodeApiClient(nodeId).request(
    `/api/rooms/${encodeURIComponent(roomId)}`,
    DiscussionRoomSchema,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
  notifyRoomSummaryUpsert(nodeId, room);
  notifyRoomsChanged();
  return room;
}

export async function deleteRoom(nodeId: string, roomId: string): Promise<DeleteRoomResponse> {
  const res = await getNodeApiClient(nodeId).request(
    `/api/rooms/${encodeURIComponent(roomId)}`,
    DeleteRoomResponseSchema,
    { method: "DELETE" },
  );
  const current = getSelectedSnapshot();
  if (current?.nodeId === nodeId && current.roomId === roomId) {
    clearDiscussionRoom();
  }
  notifyRoomRemoved(nodeId, roomId);
  notifyRoomsChanged();
  return res;
}

export async function changeRoomRound(nodeId: string, roomId: string, roundId: string, action: "retry" | "cancel") {
  const path = `/api/rooms/${encodeURIComponent(roomId)}/${action}`;
  const client = getNodeApiClient(nodeId);
  if (action === "cancel") {
    await client.request(path, z.object({ ok: z.literal(true) }), { method: "POST", body: JSON.stringify({ roundId }) });
  } else {
    const res = await client.request(path, RoomRoundResponseSchema, { method: "POST", body: JSON.stringify({ roundId, async: true }) });
    notifyRoomRoundSync(nodeId, res);
  }
  notifyRoomsChanged();
}

export async function runBlindRound(
  nodeId: string,
  roomId: string,
  input: BlindRoundRequest,
): Promise<RoomRoundResponse> {
  const res = await getNodeApiClient(nodeId).request(
    `/api/rooms/${encodeURIComponent(roomId)}/blind`,
    RoomRoundResponseSchema,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
  notifyRoomRoundSync(nodeId, res);
  notifyRoomsChanged();
  return res;
}

export async function runJudgeSynthesis(
  nodeId: string,
  roomId: string,
  input: JudgeRoundRequest,
): Promise<RoomRoundResponse> {
  const res = await getNodeApiClient(nodeId).request(
    `/api/rooms/${encodeURIComponent(roomId)}/judge`,
    RoomRoundResponseSchema,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
  notifyRoomRoundSync(nodeId, res);
  notifyRoomsChanged();
  return res;
}

export async function runMentionRound(
  nodeId: string,
  roomId: string,
  input: MentionRoundRequest,
): Promise<RoomRoundResponse> {
  const res = await getNodeApiClient(nodeId).request(
    `/api/rooms/${encodeURIComponent(roomId)}/mention`,
    RoomRoundResponseSchema,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
  notifyRoomRoundSync(nodeId, res);
  notifyRoomsChanged();
  return res;
}

export async function summarizeRoomRound(
  nodeId: string,
  roomId: string,
  input: SummarizeRoomRoundRequest,
): Promise<RoomRoundResponse> {
  const res = await getNodeApiClient(nodeId).request(
    `/api/rooms/${encodeURIComponent(roomId)}/summarize`,
    RoomRoundResponseSchema,
    { method: "POST", body: JSON.stringify(input) },
  );
  notifyRoomRoundSync(nodeId, res);
  notifyRoomsChanged();
  return res;
}

const StopRoomSeatResponseSchema = z.object({
  ok: z.literal(true),
  roomId: z.string(),
  roundId: z.string(),
  memberId: z.string(),
  stopped: z.boolean(),
  room: DiscussionRoomSchema,
});

export async function stopRoomSeat(
  nodeId: string,
  roomId: string,
  input: StopRoomSeatRequest,
) {
  const res = await getNodeApiClient(nodeId).request(
    `/api/rooms/${encodeURIComponent(roomId)}/stop-seat`,
    StopRoomSeatResponseSchema,
    { method: "POST", body: JSON.stringify(input) },
  );
  notifyRoomSummaryUpsert(nodeId, res.room);
  notifyRoomsChanged();
  return res;
}

export async function retryRoomSeat(
  nodeId: string,
  roomId: string,
  input: RetryRoomRequest,
): Promise<RoomRoundResponse> {
  const res = await getNodeApiClient(nodeId).request(
    `/api/rooms/${encodeURIComponent(roomId)}/retry`,
    RoomRoundResponseSchema,
    { method: "POST", body: JSON.stringify(input) },
  );
  notifyRoomRoundSync(nodeId, res);
  notifyRoomsChanged();
  return res;
}

const SwitchRoomMemberAccountResponseSchema = z.object({
  ok: z.literal(true),
  roomId: z.string(),
  memberId: z.string(),
  account: z.string().nullable(),
  room: DiscussionRoomSchema,
});

export async function switchRoomMemberAccount(
  nodeId: string,
  roomId: string,
  input: SwitchRoomMemberAccountRequest,
) {
  const res = await getNodeApiClient(nodeId).request(
    `/api/rooms/${encodeURIComponent(roomId)}/member-account`,
    SwitchRoomMemberAccountResponseSchema,
    { method: "POST", body: JSON.stringify(input) },
  );
  notifyRoomSummaryUpsert(nodeId, res.room);
  notifyRoomsChanged();
  return res;
}

export async function getRoomDraft(nodeId: string, roomId: string): Promise<RoomDraftPayload> {
  const res = await getNodeApiClient(nodeId).request(
    `/api/rooms/${encodeURIComponent(roomId)}/draft`,
    z.object({ draft: RoomDraftPayloadSchema }),
  );
  return res.draft;
}

export async function saveRoomDraft(
  nodeId: string,
  roomId: string,
  draft: RoomDraftPayload,
): Promise<RoomDraftPayload> {
  const res = await getNodeApiClient(nodeId).request(
    `/api/rooms/${encodeURIComponent(roomId)}/draft`,
    z.object({ ok: z.literal(true), draft: RoomDraftPayloadSchema }),
    { method: "PUT", body: JSON.stringify(draft) },
  );
  return res.draft;
}

const ApproveRoomConclusionResponseSchema = z.object({
  ok: z.literal(true),
  room: DiscussionRoomSchema,
  approvedItems: z.array(z.string()),
  memoryWritebackCount: z.number().int().nonnegative(),
  memoryWritebackSkippedEval: z.boolean(),
});

export async function approveRoomConclusion(
  nodeId: string,
  roomId: string,
  input: ApproveRoomConclusionRequest,
) {
  const res = await getNodeApiClient(nodeId).request(
    `/api/rooms/${encodeURIComponent(roomId)}/approve`,
    ApproveRoomConclusionResponseSchema,
    { method: "POST", body: JSON.stringify(input) },
  );
  notifyRoomSummaryUpsert(nodeId, res.room);
  notifyRoomsChanged();
  return res;
}

export async function exportRoomConclusion(
  nodeId: string,
  roomId: string,
  input: ExportRoomConclusionRequest,
): Promise<ExportRoomConclusionResponse> {
  const res = await getNodeApiClient(nodeId).request(
    `/api/rooms/${encodeURIComponent(roomId)}/export-conclusion`,
    ExportRoomConclusionResponseSchema,
    { method: "POST", body: JSON.stringify(input) },
  );
  notifyRoomSummaryUpsert(nodeId, res.room);
  notifyRoomsChanged();
  return res;
}
