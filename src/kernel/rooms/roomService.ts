import { randomUUID } from "node:crypto";
import {
  CreateRoomRequestSchema,
  RoomDraftPayloadSchema,
  UpdateRoomRequestSchema,
  type CreateRoomRequest,
  type DiscussionRoom,
  type DiscussionRoomSummary,
  type RoomApprovalRecord,
  type RoomConclusionExportReceipt,
  type RoomDraftPayload,
  type RoomMessage,
  type RoomSubchannelBinding,
  type UpdateRoomRequest,
} from "../../shared/contracts/rooms";
import { httpError } from "../db";
import type { EventBus } from "../eventBus";
import type { TrashStore } from "../trashStore";
import { RoomStore, toSummary, type RoomMetaFile } from "./roomStore";

export interface RoomWriteTx {
  getRoom(): DiscussionRoom;
  getMeta(): RoomMetaFile;
  appendMessages(
    msgs: RoomMessage[],
    opts?: { unrevealedRoundId?: string },
  ): { room: DiscussionRoom; appended: RoomMessage[] };
  upsertApproval(record: RoomApprovalRecord): RoomMetaFile;
  upsertExportReceipt(receipt: RoomConclusionExportReceipt): RoomMetaFile;
}

export interface RoomServiceDeps {
  dir: string;
  bus: EventBus;
  store?: RoomStore;
  trash?: TrashStore;
}

export interface DeleteRoomOptions {
  deletedBy?: string;
  onTrashed?: (info: { trashId: string; room: DiscussionRoom }) => void;
}

export interface DeleteRoomResult {
  ok: true;
  roomId: string;
  trashed?: true;
  trashId?: string;
}

/**
 * Single-writer service for discussion rooms.
 * Unifies schema validation, RoomStore disk persistence, and room-updated EventBus broadcasts
 * across both REST endpoints, RoomRunner, and capability/MCP invocations.
 */
export class RoomService {
  private readonly store: RoomStore;
  private readonly bus: EventBus;
  private readonly trash?: TrashStore;

  constructor(deps: RoomServiceDeps) {
    this.store = deps.store ?? new RoomStore(deps.dir);
    this.bus = deps.bus;
    this.trash = deps.trash;
  }

  listRooms(includeArchived = false): DiscussionRoomSummary[] {
    return this.store.list(includeArchived);
  }

  listRoomDetails(includeArchived = false): DiscussionRoom[] {
    return this.store.list(includeArchived).map((room) => this.store.get(room.roomId));
  }

  getRoom(roomId: string): DiscussionRoom {
    return this.store.get(roomId);
  }

  getRoomMeta(roomId: string): RoomMetaFile {
    return this.store.getMeta(roomId);
  }

  getSubchannels(roomId: string): Record<string, RoomSubchannelBinding> {
    return this.store.getSubchannels(roomId);
  }

  getSubchannelBinding(roomId: string, memberId: string): RoomSubchannelBinding | undefined {
    return this.store.getSubchannels(roomId)[memberId];
  }

  getDraft(roomId: string): RoomDraftPayload {
    return this.store.getDraft(roomId);
  }

  getRoomMemory(roomId: string): string | null {
    return this.store.getRoomMemory(roomId);
  }

  toSummary(room: DiscussionRoom): DiscussionRoomSummary {
    return this.store.toSummary(room);
  }

  withRoomWriteLock<T>(roomId: string, fn: () => Promise<T> | T): Promise<T> {
    return this.store.withRoomWriteLock(roomId, fn);
  }

  withRoomWriteTx<T>(roomId: string, fn: (tx: RoomWriteTx) => Promise<T> | T): Promise<T> {
    return this.store.withRoomWriteLock(roomId, () => {
      const tx: RoomWriteTx = {
        getRoom: () => this.store.get(roomId),
        getMeta: () => this.store.getMeta(roomId),
        appendMessages: (msgs, opts) => this.store.appendMessages(roomId, msgs, opts),
        upsertApproval: (record) => this.store.upsertApprovalRecordUnlocked(roomId, record),
        upsertExportReceipt: (receipt) => this.store.upsertConclusionExportUnlocked(roomId, receipt),
      };
      return fn(tx);
    });
  }

  createRoom(input: CreateRoomRequest | unknown): DiscussionRoom {
    const parsed = CreateRoomRequestSchema.parse(input);
    const created = this.store.create(parsed);
    this.bus.emit({
      type: "room-updated",
      roomId: created.roomId,
      action: "created",
      summary: this.store.toSummary(created),
    });
    return created;
  }

  updateRoom(roomId: string, patch: UpdateRoomRequest | unknown): DiscussionRoom {
    const parsed = UpdateRoomRequestSchema.parse(patch);
    const updated = this.store.update(roomId, parsed);
    this.bus.emit({
      type: "room-updated",
      roomId: updated.roomId,
      action: "updated",
      summary: this.store.toSummary(updated),
    });
    return updated;
  }

  async updateRoomAtomic(roomId: string, patch: UpdateRoomRequest | unknown): Promise<DiscussionRoom> {
    return this.store.withRoomWriteLock(roomId, () => this.updateRoom(roomId, patch));
  }

  async updateMemberAccountState(
    roomId: string,
    memberId: string,
    patch: { accountOverride?: string | null; lastAccount?: string | null },
  ): Promise<DiscussionRoom> {
    return this.store.withRoomWriteLock(roomId, () => {
      const room = this.store.get(roomId);
      const nextMembers = room.members.map((m) => {
        if (m.memberId !== memberId) return m;
        return {
          ...m,
          ...(patch.accountOverride !== undefined ? { accountOverride: patch.accountOverride } : {}),
          ...(patch.lastAccount !== undefined ? { lastAccount: patch.lastAccount } : {}),
        };
      });
      const updated = this.store.update(roomId, { members: nextMembers });
      this.bus.emit({
        type: "room-updated",
        roomId: updated.roomId,
        action: "updated",
        summary: this.store.toSummary(updated),
      });
      return updated;
    });
  }

  async appendMessages(
    roomId: string,
    msgs: RoomMessage[],
    opts?: { unrevealedRoundId?: string; requireNotArchived?: boolean },
  ): Promise<{ room: DiscussionRoom; appended: RoomMessage[] }> {
    if (opts?.requireNotArchived) {
      return this.store.withRoomWriteLock(roomId, () => {
        if (this.store.getMeta(roomId).archived) throw httpError(409, "讨论组已归档，请先恢复");
        return this.store.appendMessages(roomId, msgs, opts);
      });
    }
    return this.store.appendMessagesAtomic(roomId, msgs, opts);
  }

  async appendEvents(
    roomId: string,
    events: Array<{ op: "append" | "update" | "reveal"; messages?: RoomMessage[]; message?: RoomMessage; roundId?: string }>,
  ): Promise<DiscussionRoom> {
    return this.store.appendEventsAtomic(roomId, events);
  }

  async updateMessage(
    roomId: string,
    message: RoomMessage,
  ): Promise<{ room: DiscussionRoom; message: RoomMessage }> {
    return this.store.updateMessageAtomic(roomId, message);
  }

  async stageBlindAnswer(roomId: string, roundId: string, message: RoomMessage): Promise<RoomMetaFile> {
    return this.store.stageBlindAnswerAtomic(roomId, roundId, message);
  }

  async healStaleRevealMeta(roomId: string): Promise<string[]> {
    return this.store.healStaleRevealMetaAtomic(roomId);
  }

  async revealBlindRound(
    roomId: string,
    roundId: string,
  ): Promise<{ room: DiscussionRoom; revealed: RoomMessage[]; revealMessage: RoomMessage }> {
    const revealStub: RoomMessage = {
      messageId: randomUUID(),
      kind: "blind_reveal",
      roundId,
      mode: "blind",
      content: "本轮盲评已开牌",
      status: "ok",
      createdAt: new Date().toISOString(),
    };
    const res = await this.store.revealBlindRoundAtomic(roomId, roundId, revealStub);
    this.bus.emit({
      type: "room-updated",
      roomId: res.room.roomId,
      action: "blind-revealed",
      summary: this.store.toSummary(res.room),
      roundId,
    });
    return res;
  }

  async upsertSubchannelBinding(roomId: string, binding: RoomSubchannelBinding): Promise<RoomSubchannelBinding> {
    return this.store.upsertSubchannelBinding(roomId, binding);
  }

  async removeSubchannelBinding(roomId: string, memberId: string): Promise<void> {
    return this.store.removeSubchannelBinding(roomId, memberId);
  }

  async saveDraft(roomId: string, draft: RoomDraftPayload | unknown): Promise<RoomDraftPayload> {
    const parsed = RoomDraftPayloadSchema.parse(draft ?? {});
    return this.store.saveDraft(roomId, parsed);
  }

  async recordConclusionExport(roomId: string, receipt: RoomConclusionExportReceipt): Promise<RoomMetaFile> {
    const updated = await this.store.recordConclusionExport(roomId, receipt);
    this.bus.emit({
      type: "room-updated",
      roomId: updated.roomId,
      action: "conclusion-exported",
      summary: toSummary(updated),
      ...(receipt.roundId ? { roundId: receipt.roundId } : {}),
    });
    return updated;
  }

  async writeRoomMemory(roomId: string, markdown: string): Promise<{ updatedAt: string }> {
    return this.store.writeRoomMemory(roomId, markdown);
  }

  async markRoomDistilled(roomId: string, seq: number): Promise<void> {
    return this.store.markRoomDistilled(roomId, seq);
  }

  deleteRoom(roomId: string, opts?: DeleteRoomOptions): DeleteRoomResult {
    const room = this.store.get(roomId);
    if (!this.trash) {
      this.store.delete(roomId);
      this.bus.emit({ type: "room-updated", roomId, action: "deleted" });
      return { ok: true, roomId };
    }

    const payload = this.store.getSnapshotForTrash(roomId);
    const trashed = this.trash.put({
      kind: "generic",
      resourceId: `room:${room.roomId}`,
      title: `讨论组 · ${room.title}`,
      deletedBy: opts?.deletedBy ?? "user",
      payload,
    });
    try {
      this.store.delete(roomId);
    } catch (error) {
      if (this.store.hasIntactRoom(roomId)) {
        this.trash.permanentlyDelete(trashed.trashId, { rollback: true });
      }
      throw error;
    }
    try {
      opts?.onTrashed?.({ trashId: trashed.trashId, room });
      this.bus.emit({ type: "trash-updated", trashId: trashed.trashId });
      this.bus.emit({ type: "room-updated", roomId, action: "deleted" });
    } catch (hookError) {
      console.warn("[rooms] post-delete undo/event hook failed:", hookError);
    }
    return { ok: true, roomId, trashed: true, trashId: trashed.trashId };
  }

  restoreRoomFromSnapshot(snapshot: unknown): DiscussionRoom {
    const restored = this.store.restoreRoomFromSnapshot(snapshot);
    this.bus.emit({
      type: "room-updated",
      roomId: restored.roomId,
      action: "restored",
      summary: this.store.toSummary(restored),
    });
    return restored;
  }
}

export function createRoomService(deps: RoomServiceDeps): RoomService {
  return new RoomService(deps);
}
