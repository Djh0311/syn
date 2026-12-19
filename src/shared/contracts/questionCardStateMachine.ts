import type { PendingQuestionCard, PendingQuestionCardStatus } from "./questionCard";

export type QuestionCardPhase = "pending" | "submitting" | "answered" | "expired" | "cancelled";

export type QuestionCardExpireReason =
  | "superseded"
  | "turn_finalized"
  | "tool_failed"
  | "restarted"
  | "session_cancelled";

export type QuestionCardCancelReason = "turn_cancelled" | "session_closed" | "dismissed";

export type QuestionCardState =
  | { status: "pending"; card: PendingQuestionCard; updatedAt: string }
  | { status: "submitting"; card: PendingQuestionCard; requestId?: string; updatedAt: string }
  | { status: "answered"; card: PendingQuestionCard; answeredAt: string; runId?: string; updatedAt: string }
  | { status: "expired"; card: PendingQuestionCard; reason: QuestionCardExpireReason; updatedAt: string }
  | { status: "cancelled"; card: PendingQuestionCard; reason: QuestionCardCancelReason; updatedAt: string };

export type QuestionCardEvent =
  | { type: "BEGIN_SUBMIT"; toolCallId: string; requestId?: string; at?: string }
  | { type: "SUBMIT_SUCCEEDED"; toolCallId: string; runId?: string; at?: string }
  | { type: "SUBMIT_FAILED"; toolCallId: string; at?: string }
  | { type: "EXPIRE"; reason?: QuestionCardExpireReason; at?: string }
  | { type: "CANCEL"; reason?: QuestionCardCancelReason; at?: string };

export interface QuestionCardTransitionResult {
  state: QuestionCardState;
  transitioned: boolean;
  reason?: string;
}

export function createQuestionCardState(card: PendingQuestionCard, at = card.createdAt): QuestionCardState {
  return {
    status: "pending",
    card: { ...card, status: "pending" },
    updatedAt: at,
  };
}

export function isQuestionCardTerminal(
  state: QuestionCardState,
): state is Extract<QuestionCardState, { status: "answered" | "expired" | "cancelled" }> {
  return state.status === "answered" || state.status === "expired" || state.status === "cancelled";
}

export function toWireQuestionCardStatus(state: QuestionCardState): PendingQuestionCardStatus {
  switch (state.status) {
    case "pending":
    case "submitting":
      return "pending";
    case "answered":
      return "answered";
    case "expired":
      return "expired";
    case "cancelled":
      return "dismissed";
  }
}

export function stepQuestionCardState(
  state: QuestionCardState,
  event: QuestionCardEvent,
): QuestionCardTransitionResult {
  if (isQuestionCardTerminal(state)) {
    return { state, transitioned: false, reason: "already_terminal" };
  }

  const at = event.at ?? new Date().toISOString();

  switch (state.status) {
    case "pending": {
      switch (event.type) {
        case "BEGIN_SUBMIT":
          if (event.toolCallId !== state.card.toolCallId) {
            return { state, transitioned: false, reason: "tool_call_id_mismatch" };
          }
          return {
            state: {
              status: "submitting",
              card: state.card,
              ...(event.requestId ? { requestId: event.requestId } : {}),
              updatedAt: at,
            },
            transitioned: true,
          };
        case "SUBMIT_SUCCEEDED":
          if (event.toolCallId !== state.card.toolCallId) {
            return { state, transitioned: false, reason: "tool_call_id_mismatch" };
          }
          return {
            state: {
              status: "answered",
              card: { ...state.card, status: "answered" },
              answeredAt: at,
              ...(event.runId ? { runId: event.runId } : {}),
              updatedAt: at,
            },
            transitioned: true,
          };
        case "EXPIRE":
          return {
            state: {
              status: "expired",
              card: { ...state.card, status: "expired" },
              reason: event.reason ?? "turn_finalized",
              updatedAt: at,
            },
            transitioned: true,
          };
        case "CANCEL":
          return {
            state: {
              status: "cancelled",
              card: { ...state.card, status: "dismissed" },
              reason: event.reason ?? "turn_cancelled",
              updatedAt: at,
            },
            transitioned: true,
          };
        default:
          return { state, transitioned: false, reason: `illegal_from_pending:${event.type}` };
      }
    }

    case "submitting": {
      switch (event.type) {
        case "SUBMIT_SUCCEEDED":
          if (event.toolCallId !== state.card.toolCallId) {
            return { state, transitioned: false, reason: "tool_call_id_mismatch" };
          }
          return {
            state: {
              status: "answered",
              card: { ...state.card, status: "answered" },
              answeredAt: at,
              ...(event.runId ? { runId: event.runId } : {}),
              updatedAt: at,
            },
            transitioned: true,
          };
        case "SUBMIT_FAILED":
          if (event.toolCallId !== state.card.toolCallId) {
            return { state, transitioned: false, reason: "tool_call_id_mismatch" };
          }
          return {
            state: {
              status: "pending",
              card: { ...state.card, status: "pending" },
              updatedAt: at,
            },
            transitioned: true,
          };
        default:
          return { state, transitioned: false, reason: `illegal_from_submitting:${event.type}` };
      }
    }
  }
}

export function transitionQuestionCardState(
  state: QuestionCardState,
  event: QuestionCardEvent,
): QuestionCardState {
  return stepQuestionCardState(state, event).state;
}
