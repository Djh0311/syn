import type { RoomMode } from "../../shared/contracts/rooms";

export type RoomRoundOutcome = "ok" | "partial" | "error";

export type RoomRoundState =
  | { phase: "idle"; roomId: string }
  | {
      phase: "streaming";
      roomId: string;
      roundId: string;
      mode: RoomMode;
      activeMemberIds: string[];
      stoppedMemberIds?: string[];
      completedMemberIds?: string[];
      partialSummarized?: boolean;
      startedAt: string;
    }
  | {
      phase: "judging";
      roomId: string;
      roundId: string;
      judgeMemberId: string;
      isSteward?: boolean;
      startedAt: string;
    }
  | {
      phase: "settled";
      roomId: string;
      roundId: string;
      outcome: RoomRoundOutcome;
      settledAt: string;
      error?: string;
    };

export type RoomRoundEvent =
  | { type: "START_STREAM"; roundId: string; mode: RoomMode; activeMemberIds: string[]; at?: string }
  | { type: "SEAT_DONE"; roundId: string; memberId: string; at?: string }
  | { type: "SEAT_STOPPED"; roundId: string; memberId: string; at?: string }
  | { type: "PARTIAL_SUMMARIZE"; roundId: string; at?: string }
  | { type: "START_JUDGE"; roundId: string; judgeMemberId: string; isSteward?: boolean; at?: string }
  | { type: "SETTLE"; roundId?: string; outcome: RoomRoundOutcome; at?: string; error?: string };

export interface RoomRoundTransitionResult {
  state: RoomRoundState;
  transitioned: boolean;
  reason?: string;
}

export function createInitialRoomRoundState(roomId: string): RoomRoundState {
  return { phase: "idle", roomId };
}

export function isRoomRoundTerminal(
  state: RoomRoundState,
): state is Extract<RoomRoundState, { phase: "settled" }> {
  return state.phase === "settled";
}

export function isRoomRoundActive(state: RoomRoundState | undefined): boolean {
  return Boolean(state && (state.phase === "streaming" || state.phase === "judging"));
}

export function stepRoomRoundState(
  state: RoomRoundState,
  event: RoomRoundEvent,
): RoomRoundTransitionResult {
  if (isRoomRoundTerminal(state)) {
    return { state, transitioned: false, reason: "already_settled" };
  }

  const at = event.at ?? new Date().toISOString();

  switch (state.phase) {
    case "idle": {
      if (event.type === "START_STREAM") {
        return {
          state: {
            phase: "streaming",
            roomId: state.roomId,
            roundId: event.roundId,
            mode: event.mode,
            activeMemberIds: [...event.activeMemberIds],
            stoppedMemberIds: [],
            completedMemberIds: [],
            startedAt: at,
          },
          transitioned: true,
        };
      }
      if (event.type === "START_JUDGE") {
        return {
          state: {
            phase: "judging",
            roomId: state.roomId,
            roundId: event.roundId,
            judgeMemberId: event.judgeMemberId,
            ...(event.isSteward ? { isSteward: true } : {}),
            startedAt: at,
          },
          transitioned: true,
        };
      }
      return { state, transitioned: false, reason: `illegal_from_idle:${event.type}` };
    }

    case "streaming": {
      if (event.type === "SEAT_DONE" && event.roundId === state.roundId) {
        const remaining = state.activeMemberIds.filter((id) => id !== event.memberId);
        const completed = state.completedMemberIds?.includes(event.memberId)
          ? state.completedMemberIds
          : [...(state.completedMemberIds ?? []), event.memberId];
        return {
          state: {
            ...state,
            activeMemberIds: remaining,
            completedMemberIds: completed,
          },
          transitioned: true,
        };
      }
      if (event.type === "SEAT_STOPPED" && event.roundId === state.roundId) {
        const remaining = state.activeMemberIds.filter((id) => id !== event.memberId);
        const stopped = state.stoppedMemberIds?.includes(event.memberId)
          ? state.stoppedMemberIds
          : [...(state.stoppedMemberIds ?? []), event.memberId];
        return {
          state: {
            ...state,
            activeMemberIds: remaining,
            stoppedMemberIds: stopped,
          },
          transitioned: true,
        };
      }
      if (event.type === "PARTIAL_SUMMARIZE" && event.roundId === state.roundId) {
        return {
          state: {
            ...state,
            partialSummarized: true,
          },
          transitioned: true,
        };
      }
      if (event.type === "START_JUDGE" && event.roundId === state.roundId) {
        return {
          state: {
            phase: "judging",
            roomId: state.roomId,
            roundId: event.roundId,
            judgeMemberId: event.judgeMemberId,
            ...(event.isSteward ? { isSteward: true } : {}),
            startedAt: at,
          },
          transitioned: true,
        };
      }
      if (event.type === "SETTLE") {
        if (event.roundId && event.roundId !== state.roundId) {
          return { state, transitioned: false, reason: "round_id_mismatch" };
        }
        return {
          state: {
            phase: "settled",
            roomId: state.roomId,
            roundId: state.roundId,
            outcome: event.outcome,
            settledAt: at,
            ...(event.error ? { error: event.error } : {}),
          },
          transitioned: true,
        };
      }
      return { state, transitioned: false, reason: `illegal_from_streaming:${event.type}` };
    }

    case "judging": {
      if (event.type === "SETTLE") {
        if (event.roundId && event.roundId !== state.roundId) {
          return { state, transitioned: false, reason: "round_id_mismatch" };
        }
        return {
          state: {
            phase: "settled",
            roomId: state.roomId,
            roundId: state.roundId,
            outcome: event.outcome,
            settledAt: at,
            ...(event.error ? { error: event.error } : {}),
          },
          transitioned: true,
        };
      }
      return { state, transitioned: false, reason: `illegal_from_judging:${event.type}` };
    }
  }
}

export function transitionRoomRoundState(state: RoomRoundState, event: RoomRoundEvent): RoomRoundState {
  return stepRoomRoundState(state, event).state;
}
