import { randomUUID } from "node:crypto";
import { classifyRoomError, STEWARD_MEMBER_ID } from "../../src/kernel/rooms/roomSteward";
import type { RoomService } from "../../src/kernel/rooms/roomService";
import type { RoomStore } from "../../src/kernel/rooms/roomStore";
import type {
  RoomSubchannelEnsureInput,
  RoomSubchannelEnsureResult,
  RoomSubchannelExecutor,
  RoomSubchannelTurnInput,
  RoomSubchannelTurnOutcome,
} from "../../src/kernel/rooms/roomSubchannelTypes";
import {
  ROOM_CANCELLED_MESSAGE,
  type ActiveRoomStreamingKind,
  type DiscussionRoom,
  type RoomErrorCategory,
  type RoomMember,
  type RoomMode,
} from "../../src/shared/contracts/rooms";
import type * as P from "../../src/shared/protocol";

export interface MockRoomTurnRequest {
  room: DiscussionRoom;
  member: RoomMember;
  mode: RoomMode;
  kind: ActiveRoomStreamingKind;
  roundId: string;
  prompt: string;
  signal?: AbortSignal;
  onChunk?: (delta: string) => void;
}

export interface MockRoomTurnResult {
  ok: boolean;
  text: string;
  error?: string;
  errorCategory?: RoomErrorCategory;
  account?: string | null;
  latencyMs?: number;
}

export type MockRoomTurnHandler = (req: MockRoomTurnRequest) => Promise<MockRoomTurnResult>;

export interface CreateMockRoomSubchannelsOptions {
  store?: RoomStore;
  service?: RoomService;
  checkBotExecution?: (botId: string) => void;
  getKind?: (roomId: string, roundId: string, memberId: string) => ActiveRoomStreamingKind | undefined;
}

function inferStreamingKind(prompt: string, memberId: string, mode: RoomMode): ActiveRoomStreamingKind {
  if (memberId === STEWARD_MEMBER_ID) return "steward_summary";
  if (prompt.includes("综合裁判") && prompt.includes("各成员有效回答如下")) return "judge_summary";
  if (prompt.includes("自由追问环节")) return "mention_reply";
  if (prompt.includes("独立盲评会诊")) return "blind_answer";
  return mode === "mention" ? "mention_reply" : "blind_answer";
}

function fallbackRoom(roomId: string, title = "讨论组"): DiscussionRoom {
  const now = new Date().toISOString();
  return {
    roomId: roomId || "unknown",
    title,
    mode: "blind",
    members: [],
    archived: false,
    trimmedCount: 0,
    messages: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function createMockRoomSubchannels(
  handler: MockRoomTurnHandler,
  opts: CreateMockRoomSubchannelsOptions = {},
): RoomSubchannelExecutor {
  const activeAbortByThread = new Map<string, AbortController>();
  const metaByThread = new Map<string, { roomId: string; roomTitle: string; member: RoomMember; account: string | null }>();

  const readRoom = (roomId: string, roomTitle?: string): DiscussionRoom => {
    if (!roomId) return fallbackRoom("unknown", roomTitle);
    try {
      if (opts.service) return opts.service.getRoom(roomId);
      if (opts.store) return opts.store.get(roomId);
    } catch {
      return fallbackRoom(roomId, roomTitle);
    }
    return fallbackRoom(roomId, roomTitle);
  };

  return {
    async ensureSubchannel(input: RoomSubchannelEnsureInput): Promise<RoomSubchannelEnsureResult> {
      const recreated = !input.existingThreadId;
      const threadId = input.existingThreadId || `sub:${input.roomId}:${input.member.memberId}:${randomUUID().slice(0, 8)}`;
      metaByThread.set(threadId, {
        roomId: input.roomId,
        roomTitle: input.roomTitle,
        member: input.member,
        account: input.member.accountOverride ?? input.member.lastAccount ?? null,
      });
      const now = new Date().toISOString();
      const thread: P.ThreadRecord = {
        threadId,
        projectId: input.targetProjectId ?? "room-system",
        entryId: input.member.entryId,
        title: `${input.roomTitle} · ${input.member.label}`,
        status: "idle",
        archived: false,
        queuedCount: 0,
        originKind: "room",
        createdAt: now,
        updatedAt: now,
        lastActivityAt: now,
      };
      return { thread, recreated, previousThreadId: null };
    },

    async executeTurn(input: RoomSubchannelTurnInput): Promise<RoomSubchannelTurnOutcome> {
      const started = Date.now();
      const info = metaByThread.get(input.threadId);
      const roomId = info?.roomId ?? input.ledger.roomId ?? "";
      const room = readRoom(roomId, info?.roomTitle);
      const member = info?.member ?? {
        memberId: input.ledger.memberId,
        label: input.ledger.memberId,
        entryId: input.entryId ?? "default",
      };
      const localCtrl = new AbortController();
      activeAbortByThread.set(input.threadId, localCtrl);
      const combinedSignal = input.signal ? AbortSignal.any([input.signal, localCtrl.signal]) : localCtrl.signal;
      const kind =
        opts.getKind?.(roomId, input.ledger.roundId, input.ledger.memberId) ??
        inferStreamingKind(input.prompt, member.memberId, room.mode);
      try {
        if (combinedSignal.aborted) {
          return {
            ok: false,
            content: "",
            account: info?.account ?? null,
            latencyMs: 0,
            error: ROOM_CANCELLED_MESSAGE,
            errorCategory: "cancelled",
            threadId: input.threadId,
          };
        }
        if (member.botId) opts.checkBotExecution?.(member.botId);
        const res = await handler({
          room,
          member,
          mode: room.mode,
          kind,
          roundId: input.ledger.roundId,
          prompt: input.prompt,
          signal: combinedSignal,
          onChunk: input.onDelta,
        });
        const ok = Boolean(res.ok && res.text?.trim());
        return {
          ok,
          content: res.text ?? "",
          account: res.account !== undefined ? res.account : (input.accountOverride ?? info?.account ?? null),
          latencyMs: Math.max(0, Math.round(res.latencyMs ?? Date.now() - started)),
          ...(ok ? {} : { error: res.error || "成员未返回有效回答" }),
          ...(res.errorCategory ? { errorCategory: res.errorCategory } : {}),
          threadId: input.threadId,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          content: "",
          account: input.accountOverride ?? info?.account ?? null,
          latencyMs: Math.max(0, Date.now() - started),
          error: msg,
          errorCategory: classifyRoomError(msg, combinedSignal.aborted),
          threadId: input.threadId,
        };
      } finally {
        activeAbortByThread.delete(input.threadId);
      }
    },

    async cancelTurn(threadId: string) {
      activeAbortByThread.get(threadId)?.abort();
    },

    async switchAccount(threadId: string, account: string | null) {
      const info = metaByThread.get(threadId);
      if (info) info.account = account;
      return { account };
    },
  };
}
