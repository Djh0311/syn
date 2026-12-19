import type {
  DiscussionRoom,
  DiscussionRoomDetailResponse,
  DiscussionRoomSummary,
  RoomRoundResponse,
} from "../../shared/contracts/rooms";

/**
 * Late-bound bridge from `roomsClient` HTTP mutations to `roomsStore` cache mutators.
 * Keeps `roomsStore -> roomsClient -> roomsStoreBridge` strictly acyclic while letting
 * `roomsStore` call `roomsClient` directly (and preserving `vi.spyOn(roomsClient, ...)`).
 */
export interface RoomsStoreMutators {
  applyRoomDetail: (nodeId: string, detail: DiscussionRoomDetailResponse) => void;
  applyRoomRemoved: (nodeId: string, roomId: string) => void;
  applyRoomRoundSync: (nodeId: string, res: RoomRoundResponse) => void;
  applyRoomSummaryUpsert: (nodeId: string, room: DiscussionRoom | DiscussionRoomSummary) => void;
}

let mutators: RoomsStoreMutators | null = null;

export function registerRoomsStoreMutators(next: RoomsStoreMutators): void {
  mutators = next;
}

export function notifyRoomDetailApplied(nodeId: string, detail: DiscussionRoomDetailResponse): void {
  mutators?.applyRoomDetail(nodeId, detail);
}

export function notifyRoomRemoved(nodeId: string, roomId: string): void {
  mutators?.applyRoomRemoved(nodeId, roomId);
}

export function notifyRoomRoundSync(nodeId: string, res: RoomRoundResponse): void {
  mutators?.applyRoomRoundSync(nodeId, res);
}

export function notifyRoomSummaryUpsert(nodeId: string, room: DiscussionRoom | DiscussionRoomSummary): void {
  mutators?.applyRoomSummaryUpsert(nodeId, room);
}
