export type TurnOutcome = "ok" | "error" | "cancelled";

export type TurnCancelReason = "user" | "steer" | "timeout" | "error";

export type TurnState =
  | { phase: "idle" }
  | { phase: "running"; runId?: string; turnId?: string }
  | { phase: "waiting_approval"; runId?: string; turnId?: string; approvalId?: string }
  | { phase: "waiting_question"; runId?: string; turnId?: string; toolCallId?: string }
  | { phase: "cancelling"; runId?: string; turnId?: string; reason?: TurnCancelReason }
  | { phase: "settled"; outcome: TurnOutcome; runId?: string; turnId?: string; settledAt: number; reason?: string };

export type TurnEvent =
  | { type: "START"; runId?: string; turnId?: string }
  | { type: "REQUEST_APPROVAL"; approvalId?: string }
  | { type: "RESOLVE_APPROVAL"; remainingCount?: number }
  | { type: "REQUEST_QUESTION"; toolCallId?: string }
  | { type: "RESOLVE_QUESTION" }
  | { type: "CANCEL"; reason?: TurnCancelReason }
  | { type: "SETTLE"; outcome: TurnOutcome; at?: number; reason?: string };

export interface TurnTransitionResult {
  state: TurnState;
  transitioned: boolean;
  reason?: string;
}

export function createInitialTurnState(): TurnState {
  return { phase: "idle" };
}

export function isTurnTerminal(state: TurnState): state is Extract<TurnState, { phase: "settled" }> {
  return state.phase === "settled";
}

export function stepTurnState(state: TurnState, event: TurnEvent): TurnTransitionResult {
  if (isTurnTerminal(state)) {
    return { state, transitioned: false, reason: "already_settled" };
  }

  switch (state.phase) {
    case "idle": {
      if (event.type === "START") {
        return {
          state: { phase: "running", runId: event.runId, turnId: event.turnId },
          transitioned: true,
        };
      }
      return { state, transitioned: false, reason: `illegal_from_idle:${event.type}` };
    }

    case "running": {
      switch (event.type) {
        case "REQUEST_APPROVAL":
          return {
            state: { phase: "waiting_approval", runId: state.runId, turnId: state.turnId, approvalId: event.approvalId },
            transitioned: true,
          };
        case "REQUEST_QUESTION":
          return {
            state: { phase: "waiting_question", runId: state.runId, turnId: state.turnId, toolCallId: event.toolCallId },
            transitioned: true,
          };
        case "CANCEL":
          return {
            state: { phase: "cancelling", runId: state.runId, turnId: state.turnId, reason: event.reason },
            transitioned: true,
          };
        case "SETTLE":
          return {
            state: {
              phase: "settled",
              outcome: event.outcome,
              runId: state.runId,
              turnId: state.turnId,
              settledAt: event.at ?? Date.now(),
              ...(event.reason ? { reason: event.reason } : {}),
            },
            transitioned: true,
          };
        default:
          return { state, transitioned: false, reason: `illegal_from_running:${event.type}` };
      }
    }

    case "waiting_approval": {
      switch (event.type) {
        case "REQUEST_APPROVAL":
          return {
            state: { phase: "waiting_approval", runId: state.runId, turnId: state.turnId, approvalId: event.approvalId },
            transitioned: true,
          };
        case "RESOLVE_APPROVAL":
          if ((event.remainingCount ?? 0) > 0) {
            return { state, transitioned: false, reason: "approvals_still_pending" };
          }
          return {
            state: { phase: "running", runId: state.runId, turnId: state.turnId },
            transitioned: true,
          };
        case "CANCEL":
          return {
            state: { phase: "cancelling", runId: state.runId, turnId: state.turnId, reason: event.reason },
            transitioned: true,
          };
        case "SETTLE":
          return {
            state: {
              phase: "settled",
              outcome: event.outcome,
              runId: state.runId,
              turnId: state.turnId,
              settledAt: event.at ?? Date.now(),
              ...(event.reason ? { reason: event.reason } : {}),
            },
            transitioned: true,
          };
        default:
          return { state, transitioned: false, reason: `illegal_from_waiting_approval:${event.type}` };
      }
    }

    case "waiting_question": {
      switch (event.type) {
        case "REQUEST_QUESTION":
          return {
            state: { phase: "waiting_question", runId: state.runId, turnId: state.turnId, toolCallId: event.toolCallId },
            transitioned: true,
          };
        case "RESOLVE_QUESTION":
          return {
            state: { phase: "running", runId: state.runId, turnId: state.turnId },
            transitioned: true,
          };
        case "CANCEL":
          return {
            state: { phase: "cancelling", runId: state.runId, turnId: state.turnId, reason: event.reason },
            transitioned: true,
          };
        case "SETTLE":
          return {
            state: {
              phase: "settled",
              outcome: event.outcome,
              runId: state.runId,
              turnId: state.turnId,
              settledAt: event.at ?? Date.now(),
              ...(event.reason ? { reason: event.reason } : {}),
            },
            transitioned: true,
          };
        default:
          return { state, transitioned: false, reason: `illegal_from_waiting_question:${event.type}` };
      }
    }

    case "cancelling": {
      if (event.type === "SETTLE") {
        return {
          state: {
            phase: "settled",
            outcome: event.outcome,
            runId: state.runId,
            turnId: state.turnId,
            settledAt: event.at ?? Date.now(),
            ...(event.reason ?? state.reason ? { reason: event.reason ?? state.reason } : {}),
          },
          transitioned: true,
        };
      }
      return { state, transitioned: false, reason: `illegal_from_cancelling:${event.type}` };
    }
  }
}

export function transitionTurnState(state: TurnState, event: TurnEvent): TurnState {
  return stepTurnState(state, event).state;
}
