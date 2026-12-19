import type { RoomStreamWsEvent, RoomUpdatedWsEvent } from "../../shared/contracts/rooms";

/**
 * Late-bound bridge from the chat socket pipeline to the rooms store.
 * `chatSessionStore` (loaded by `workbenchStore`) must not import `roomsStore` statically: that would pull
 * `roomsClient` -> `apiClient` -> `workbenchStore` into a cycle. `roomsStore` registers itself on load.
 */
export interface RoomsWsHooks {
  applyWsEvent: (nodeId: string, event: RoomUpdatedWsEvent | RoomStreamWsEvent, cursor?: number) => void;
  onNodeReconnected: (nodeId: string) => unknown;
}

let hooks: RoomsWsHooks | null = null;

export function registerRoomsWsHooks(next: RoomsWsHooks): void {
  hooks = next;
}

export function applyRoomWsEvent(nodeId: string, event: RoomUpdatedWsEvent | RoomStreamWsEvent, cursor?: number): void {
  hooks?.applyWsEvent(nodeId, event, cursor);
}

export function notifyRoomsNodeReconnected(nodeId: string): Promise<void> {
  return Promise.resolve(hooks?.onNodeReconnected(nodeId)).then(() => undefined);
}
