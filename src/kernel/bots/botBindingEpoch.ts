import { randomUUID } from "node:crypto";

export const REBIND_EPOCH_PREFIX = "rebind-";
export const INIT_EPOCH_PREFIX = "init-";

export function createInitialBindingEpoch(): string {
  return `${INIT_EPOCH_PREFIX}${randomUUID()}`;
}

export function createRebindBindingEpoch(): string {
  return `${REBIND_EPOCH_PREFIX}${randomUUID()}`;
}

export function isReboundBindingEpoch(epoch?: string | null): boolean {
  return typeof epoch === "string" && epoch.startsWith(REBIND_EPOCH_PREFIX);
}

/**
 * Determine whether a persisted record's bindingEpoch matches the bot's current bindingEpoch.
 * - Un-rebound / legacy bots remain 100% backwards-compatible with legacy rows lacking bindingEpoch.
 * - Once a bot rebinds projects (`rebind-<uuid>`), any prior-epoch or legacy row is strictly rejected.
 */
export function matchesBindingEpoch(
  currentEpoch?: string | null,
  recordEpoch?: string | null,
): boolean {
  const cur = currentEpoch?.trim() || null;
  const rec = recordEpoch?.trim() || null;
  if (!cur) return true;
  if (rec) return rec === cur;
  return !isReboundBindingEpoch(cur);
}

/**
 * Storage scope key for `pendingCallbacksStore`:
 * - Un-rebound bots continue using `<botId>` for 100% compatibility.
 * - Rebound bots use `<botId>__<bindingEpoch>` so prior project's callbacks stay untouched in place.
 */
export function pendingCallbackScopeKey(botId: string, bindingEpoch?: string | null): string {
  if (isReboundBindingEpoch(bindingEpoch)) {
    return `${botId}__${bindingEpoch}`;
  }
  return botId;
}

export interface BotTurnSettledMeta {
  willContinueCloseout?: boolean;
  runId?: string;
  requestId?: string;
  summary?: string;
  userText?: string;
  createdBy?: string;
  startedAt?: string;
  finishedAt?: string;
  touchedFiles?: string[];
  outcome?: "ok" | "error" | "cancelled";
}
