export type DesktopUpgradePhase =
  | "idle"
  | "checking_locks"
  | "backing_up"
  | "swapping"
  | "verifying"
  | "committed"
  | "rolling_back"
  | "rolled_back"
  | "failed";

export type DesktopUpgradeOperation = "apply" | "rollback";

export type DesktopUpgradeState =
  | { phase: "idle" }
  | { phase: "checking_locks"; operation: DesktopUpgradeOperation; version?: string; backupId?: string }
  | { phase: "backing_up"; operation: "apply"; version: string }
  | { phase: "swapping"; operation: DesktopUpgradeOperation; version?: string; backupId?: string }
  | { phase: "verifying"; operation: DesktopUpgradeOperation; version?: string; backupId?: string }
  | { phase: "committed"; operation: "apply"; version: string; backupId?: string | null; at: string }
  | { phase: "rolling_back"; operation: DesktopUpgradeOperation; version?: string; backupId?: string; reason?: string }
  | { phase: "rolled_back"; operation: DesktopUpgradeOperation; version?: string; backupId?: string; at: string; reason?: string }
  | { phase: "failed"; operation: DesktopUpgradeOperation; version?: string; code?: string; message: string; at: string };

export type DesktopUpgradeEvent =
  | { type: "BEGIN_CHECK_LOCKS"; operation: DesktopUpgradeOperation; version?: string; backupId?: string }
  | { type: "BEGIN_BACKUP"; version?: string }
  | { type: "BEGIN_SWAP"; backupId?: string }
  | { type: "BEGIN_VERIFY" }
  | { type: "COMMIT"; backupId?: string | null; at?: string }
  | { type: "BEGIN_ROLLBACK"; reason?: string }
  | { type: "ROLLBACK_COMPLETE"; at?: string }
  | { type: "FAIL"; code?: string; message: string; at?: string };

export interface DesktopUpgradeTransitionResult {
  state: DesktopUpgradeState;
  transitioned: boolean;
  reason?: string;
}

export function createInitialDesktopUpgradeState(): DesktopUpgradeState {
  return { phase: "idle" };
}

export function isDesktopUpgradeTerminal(
  state: DesktopUpgradeState,
): state is Extract<DesktopUpgradeState, { phase: "committed" | "rolled_back" | "failed" }> {
  return state.phase === "committed" || state.phase === "rolled_back" || state.phase === "failed";
}

export function stepDesktopUpgradeState(
  state: DesktopUpgradeState,
  event: DesktopUpgradeEvent,
): DesktopUpgradeTransitionResult {
  if (isDesktopUpgradeTerminal(state)) {
    return { state, transitioned: false, reason: "already_terminal" };
  }

  const at = "at" in event && event.at ? event.at : new Date().toISOString();

  switch (state.phase) {
    case "idle": {
      if (event.type === "BEGIN_CHECK_LOCKS") {
        return {
          state: {
            phase: "checking_locks",
            operation: event.operation,
            ...(event.version ? { version: event.version } : {}),
            ...(event.backupId ? { backupId: event.backupId } : {}),
          },
          transitioned: true,
        };
      }
      return { state, transitioned: false, reason: `illegal_from_idle:${event.type}` };
    }

    case "checking_locks": {
      switch (event.type) {
        case "BEGIN_BACKUP":
          if (state.operation !== "apply") {
            return { state, transitioned: false, reason: "backup_only_for_apply" };
          }
          return {
            state: { phase: "backing_up", operation: "apply", version: event.version ?? state.version ?? "" },
            transitioned: true,
          };
        case "BEGIN_SWAP":
          if (state.operation !== "rollback") {
            return { state, transitioned: false, reason: "apply_must_backup_before_swap" };
          }
          return {
            state: {
              phase: "swapping",
              operation: state.operation,
              ...(state.version ? { version: state.version } : {}),
              ...(event.backupId ?? state.backupId ? { backupId: event.backupId ?? state.backupId } : {}),
            },
            transitioned: true,
          };
        case "BEGIN_ROLLBACK":
          return {
            state: {
              phase: "rolling_back",
              operation: state.operation,
              ...(state.version ? { version: state.version } : {}),
              ...(state.backupId ? { backupId: state.backupId } : {}),
              ...(event.reason ? { reason: event.reason } : {}),
            },
            transitioned: true,
          };
        case "FAIL":
          return {
            state: {
              phase: "failed",
              operation: state.operation,
              ...(state.version ? { version: state.version } : {}),
              ...(event.code ? { code: event.code } : {}),
              message: event.message,
              at,
            },
            transitioned: true,
          };
        default:
          return { state, transitioned: false, reason: `illegal_from_checking_locks:${event.type}` };
      }
    }

    case "backing_up": {
      switch (event.type) {
        case "BEGIN_SWAP":
          return {
            state: {
              phase: "swapping",
              operation: "apply",
              version: state.version,
              ...(event.backupId ? { backupId: event.backupId } : {}),
            },
            transitioned: true,
          };
        case "FAIL":
          return {
            state: {
              phase: "failed",
              operation: "apply",
              version: state.version,
              ...(event.code ? { code: event.code } : {}),
              message: event.message,
              at,
            },
            transitioned: true,
          };
        default:
          return { state, transitioned: false, reason: `illegal_from_backing_up:${event.type}` };
      }
    }

    case "swapping": {
      switch (event.type) {
        case "BEGIN_VERIFY":
          return {
            state: {
              phase: "verifying",
              operation: state.operation,
              ...(state.version ? { version: state.version } : {}),
              ...(state.backupId ? { backupId: state.backupId } : {}),
            },
            transitioned: true,
          };
        case "BEGIN_ROLLBACK":
          return {
            state: {
              phase: "rolling_back",
              operation: state.operation,
              ...(state.version ? { version: state.version } : {}),
              ...(state.backupId ? { backupId: state.backupId } : {}),
              ...(event.reason ? { reason: event.reason } : {}),
            },
            transitioned: true,
          };
        case "FAIL":
          return {
            state: {
              phase: "failed",
              operation: state.operation,
              ...(state.version ? { version: state.version } : {}),
              ...(event.code ? { code: event.code } : {}),
              message: event.message,
              at,
            },
            transitioned: true,
          };
        default:
          return { state, transitioned: false, reason: `illegal_from_swapping:${event.type}` };
      }
    }

    case "verifying": {
      switch (event.type) {
        case "COMMIT":
          if (state.operation !== "apply") {
            return { state, transitioned: false, reason: "commit_only_for_apply" };
          }
          return {
            state: {
              phase: "committed",
              operation: "apply",
              version: state.version ?? "",
              backupId: event.backupId ?? state.backupId ?? null,
              at,
            },
            transitioned: true,
          };
        case "ROLLBACK_COMPLETE":
          if (state.operation !== "rollback") {
            return { state, transitioned: false, reason: "rollback_complete_only_for_rollback" };
          }
          return {
            state: {
              phase: "rolled_back",
              operation: "rollback",
              ...(state.version ? { version: state.version } : {}),
              ...(state.backupId ? { backupId: state.backupId } : {}),
              at,
            },
            transitioned: true,
          };
        case "BEGIN_ROLLBACK":
          return {
            state: {
              phase: "rolling_back",
              operation: state.operation,
              ...(state.version ? { version: state.version } : {}),
              ...(state.backupId ? { backupId: state.backupId } : {}),
              ...(event.reason ? { reason: event.reason } : {}),
            },
            transitioned: true,
          };
        case "FAIL":
          return {
            state: {
              phase: "failed",
              operation: state.operation,
              ...(state.version ? { version: state.version } : {}),
              ...(event.code ? { code: event.code } : {}),
              message: event.message,
              at,
            },
            transitioned: true,
          };
        default:
          return { state, transitioned: false, reason: `illegal_from_verifying:${event.type}` };
      }
    }

    case "rolling_back": {
      switch (event.type) {
        case "ROLLBACK_COMPLETE":
          return {
            state: {
              phase: "rolled_back",
              operation: state.operation,
              ...(state.version ? { version: state.version } : {}),
              ...(state.backupId ? { backupId: state.backupId } : {}),
              at,
              ...(state.reason ? { reason: state.reason } : {}),
            },
            transitioned: true,
          };
        case "FAIL":
          return {
            state: {
              phase: "failed",
              operation: state.operation,
              ...(state.version ? { version: state.version } : {}),
              ...(event.code ? { code: event.code } : {}),
              message: event.message,
              at,
            },
            transitioned: true,
          };
        default:
          return { state, transitioned: false, reason: `illegal_from_rolling_back:${event.type}` };
      }
    }
  }
}

export function transitionDesktopUpgradeState(
  state: DesktopUpgradeState,
  event: DesktopUpgradeEvent,
): DesktopUpgradeState {
  return stepDesktopUpgradeState(state, event).state;
}

export function createDesktopUpgradeTracker() {
  let current = createInitialDesktopUpgradeState();
  return {
    state: () => current,
    step(event: DesktopUpgradeEvent): DesktopUpgradeTransitionResult {
      const res = stepDesktopUpgradeState(current, event);
      current = res.state;
      return res;
    },
    settleOnce(
      event: Extract<DesktopUpgradeEvent, { type: "COMMIT" | "ROLLBACK_COMPLETE" | "FAIL" }>,
      onSettled: (terminal: Extract<DesktopUpgradeState, { phase: "committed" | "rolled_back" | "failed" }>) => void,
    ): boolean {
      if (isDesktopUpgradeTerminal(current)) return false;
      const res = stepDesktopUpgradeState(current, event);
      current = res.state;
      if (res.transitioned && isDesktopUpgradeTerminal(current)) {
        onSettled(current);
        return true;
      }
      return false;
    },
  };
}
