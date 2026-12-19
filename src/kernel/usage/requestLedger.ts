import { join } from "node:path";
import { turnCoverage, turnTokenCount, uncachedTurnInput } from "../../shared/usageTokens";
import { publicField } from "../../infra/gateway/publicField";
import type { ThreadRecord } from "../../shared/protocol";
import { loadRates } from "./pricing";
import {
  callIdOf, gatewayRow, hashSession, readCachedDirectRows, readTurnLedgerFiles, sessionKeyOf,
  type LedgerRow,
} from "./turnLedger";

export const UNASSIGNED_USAGE = "__unassigned__";
const day = 86_400_000;
type UsageThreadIdentity = Pick<ThreadRecord, "threadId" | "projectId">;
export type UsageThread = UsageThreadIdentity & Partial<Pick<ThreadRecord, "acpSessionId" | "entryId" | "parentThreadId" | "title">>;
type Candidate = ReturnType<typeof readCachedDirectRows>["rows"][number];
type Turn = ReturnType<typeof readTurnLedgerFiles>["turns"][number];

export function gatewayUsageFiles(dir: string, start: number, end: number) {
  const root = join(dir, "account-gateway");
  const files = [join(root, "usage.jsonl")];
  const date = new Date(start);
  date.setUTCHours(0, 0, 0, 0);
  for (let t = +date; t < end; t += day) {
    files.push(join(root, "routing", `${new Date(t).toISOString().slice(0, 10)}.jsonl`));
  }
  return files;
}

function add<T>(index: Map<string, Set<T>>, key: string | undefined, value: T) {
  if (!key) return;
  let matches = index.get(key);
  if (!matches) index.set(key, matches = new Set());
  matches.add(value);
}

const knownBillingMode = (raw: unknown): NonNullable<LedgerRow["billingMode"]> =>
  raw === "free" || raw === "subscription" || raw === "metered" ? raw : "unknown";
const chargedUsdOf = (raw: unknown) =>
  typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : null;
const receiptSessions = new WeakMap<LedgerRow, string[]>();
export const requestSessionKeys = (row: LedgerRow) => receiptSessions.get(row);

function fillUniqueReceipt(request: LedgerRow, turn: LedgerRow) {
  if (turnCoverage(turn) === "missing" || turnCoverage(request) === "complete") return false;
  const turnTotal = turnTokenCount(turn);
  const requestTotal = turnTokenCount(request);
  const counts = {
    inputTokens: uncachedTurnInput(turn), outputTokens: turn.outputTokens,
    cacheReadTokens: turn.cacheReadTokens, cacheWriteTokens: turn.cacheWriteTokens, reasoningTokens: turn.reasoningTokens,
  };
  const keys = Object.keys(counts) as (keyof typeof counts)[];
  if ((requestTotal !== null && turnTotal !== null && requestTotal !== turnTotal) ||
    keys.some(key => request[key] !== null && counts[key] !== null && request[key] !== counts[key])) return false;
  const filled = Object.fromEntries(keys.map(key => [key, request[key] ?? counts[key]]));
  if ((requestTotal === null && turnTotal !== null) || keys.some(key => filled[key] !== request[key])) {
    Object.assign(request, filled, { totalTokens: request.totalTokens ?? turnTotal, usageEvidence: "turn" });
  }
  return true;
}

function outstandingTurn(turn: LedgerRow, requests: LedgerRow[]) {
  if (requests.length === 0) return { ...turn };
  if (turnCoverage(turn) === "missing") return;
  const declared = new Set([turn.callId, ...(turn.callIds ?? [])].filter(Boolean));
  const missingReceipt = [...declared].some(callId => !requests.some(request => request.callId === callId));
  const first = requests[0]!;
  if (requests.length === 1 && !missingReceipt && (first.upstreamAttempt ?? 1) === 1 && fillUniqueReceipt(first, turn)) return;
  const amounts = requests.map(turnTokenCount);
  const measured = amounts.reduce<number>((sum, n) => sum + (n ?? 0), 0);
  const incomplete = missingReceipt || amounts.some(n => n === null) || requests.some(request =>
    (request.upstreamAttempt ?? 1) > requests.filter(other => other.callId === request.callId).length);
  const total = turnTokenCount(turn);
  if (incomplete || total === null || total > measured) return { ...turn, reconciliation: "turn-coverage" as const };
}

export function readRequestLedger(dir: string, now = Date.now(), lookback = 31, threads: readonly UsageThread[] = []) {
  const start = now - lookback * day;
  const { turns, corruptLines: turnCorruptLines } = readTurnLedgerFiles(dir, start, now);
  const inRange = (time: number) => time >= start && time < now;
  const threadIndex = new Map(threads.map(thread => [thread.threadId, thread]));
  const sessions = new Map<string, Set<UsageThread>>();
  for (const thread of threads) add(sessions, hashSession(thread.acpSessionId), thread);

  const byCall = new Map<string, Set<Turn>>();
  const byRun = new Map<string, Set<Turn>>();
  const byTurn = new Map<string, Set<Turn>>();
  for (const turn of turns) {
    const { row, sessionKey } = turn;
    const thread = threadIndex.get(row.threadId) ?? { threadId: row.threadId, projectId: row.projectId, entryId: row.entryId };
    threadIndex.set(row.threadId, thread);
    add(sessions, sessionKey, thread);
    for (const id of [row.callId, ...row.callIds ?? []]) add(byCall, id, turn);
    add(byRun, row.id, turn);
    add(byTurn, row.turnId, turn);
  }

  let corruptLines = turnCorruptLines;
  const receipts = new Map<string, Candidate[]>();
  function addReceipt(id: string, candidate: Candidate) {
    if (!inRange(candidate.time) || candidate.raw.requestObserved === false) return;
    const copies = receipts.get(id);
    if (copies) copies.push(candidate);
    else receipts.set(id, [candidate]);
  }
  for (const file of gatewayUsageFiles(dir, start, now)) {
    const loaded = readCachedDirectRows(file);
    corruptLines += loaded.corruptLines;
    for (const candidate of loaded.rows) {
      const id = callIdOf(candidate.raw.requestId) ?? candidate.callId;
      addReceipt(id, candidate);
      if (Array.isArray(candidate.raw.upstreamAttempts)) {
        for (const [index, attempt] of candidate.raw.upstreamAttempts.entries()) {
          if (!attempt || typeof attempt !== "object" || !Number.isFinite(Date.parse(attempt.t))) continue;
          const { t, provider, account, accountKey, upstreamModel, status, billingMode, usage, chargedUsd, effort } = attempt;
          addReceipt(`${id}:attempt:${index + 1}`, { ...candidate, time: Date.parse(t), raw: {
            ...candidate.raw, provider, account, accountKey, upstreamModel, status, billingMode, usage, effort,
            chargedUsd, complete: false, unitPrice: undefined, upstreamReceiptId: undefined, nestedAttempt: true,
            upstreamAttempt: index + 1, attempts: index + 1,
          } });
        }
      }
    }
  }

  let rates: ReturnType<typeof loadRates> | undefined;
  const price = (model: string) => {
    const rate = (rates ??= loadRates())(model);
    return rate ? { ...rate, capturedAt: new Date(now).toISOString() } : null;
  };
  const requestsByTurn = new Map<Turn, LedgerRow[]>();
  const rows: LedgerRow[] = [];
  for (const [id, copies] of receipts) {
    const owners = new Map<string, UsageThread>();
    const projects = new Set<string>();
    const addOwner = (thread: UsageThread) => { owners.set(thread.threadId, thread); projects.add(thread.projectId); };
    const exactTurns = new Set<Turn>();
    const possibleTurns = new Set<Turn>();
    const fields = (copy: Candidate) => [
      byCall.get(copy.callId), byRun.get(callIdOf(copy.raw.runId) ?? copy.callId),
      copy.turnId && !callIdOf(copy.raw.runId) ? byTurn.get(copy.turnId) : undefined,
    ];
    let best: LedgerRow | undefined;
    let bestScore = -1;
    const charges = new Set<number>();
    for (const copy of copies) {
      const charge = chargedUsdOf(copy.raw.chargedUsd);
      if (charge !== null) charges.add(charge);
      const knownThread = threadIndex.get(callIdOf(copy.raw.threadId) ?? "");
      const boundThreads = new Set<string>();
      for (const matches of fields(copy)) {
        for (const turn of matches ?? []) {
          possibleTurns.add(turn);
          boundThreads.add(turn.row.threadId);
          addOwner({ ...threadIndex.get(turn.row.threadId), threadId: turn.row.threadId, projectId: turn.row.projectId });
          if (matches?.size === 1) exactTurns.add(turn);
        }
      }
      if (knownThread && !boundThreads.has(knownThread.threadId)) addOwner(knownThread);
      const row = gatewayRow(copy.raw, copy.time, id, price);
      if (!row) continue;
      const score = Number(row.totalTokens !== null) * 8 + [row.inputTokens, row.outputTokens,
        row.cacheReadTokens, row.cacheWriteTokens, row.reasoningTokens].filter(n => n !== null).length;
      if (score > bestScore) {
        const accountKey = callIdOf(copy.raw.accountKey);
        const attempt = copy.raw.upstreamAttempt ?? copy.raw.attempts;
        best = { ...row, callId: copy.callId, billingMode: knownBillingMode(copy.raw.billingMode),
          ...(accountKey ? { account: accountKey, accountAlias: publicField(copy.raw.account) } : {}),
          upstreamReceiptId: callIdOf(copy.raw.upstreamReceiptId),
          upstreamAttempt: Number.isSafeInteger(attempt) && attempt > 0 ? attempt : undefined,
          nestedAttempt: copy.raw.nestedAttempt === true,
          status: copy.raw.complete === false ? "error" : row.status,
        };
        bestScore = score;
      }
    }
    if (!best) continue;
    if (owners.size === 0) {
      for (const { raw } of copies) {
        for (const thread of sessions.get(sessionKeyOf(raw) ?? "") ?? []) addOwner(thread);
      }
    }
    const ownershipConflict = owners.size > 1 || projects.size > 1;
    const owner = ownershipConflict ? undefined : owners.values().next().value;
    const turn = owner && exactTurns.size === 1 ? exactTurns.values().next().value : undefined;
    const ambiguousCoverage = !turn && [...possibleTurns].some(candidate => turnCoverage(candidate.row) !== "missing");
    const request: LedgerRow = {
      ...best, requestSource: "gateway", linkedThread: !!owner, ownershipConflict,
      projectId: owner?.projectId ?? UNASSIGNED_USAGE,
      threadId: owner?.threadId ?? UNASSIGNED_USAGE,
      entryId: owner?.entryId ?? best.entryId,
      retryCount: turn?.row.retryCount ?? 0,
      roomId: turn?.row.roomId, roundId: turn?.row.roundId, memberId: turn?.row.memberId, machineId: turn?.row.machineId,
      retryRelation: turn?.row.retryRelation, cliVersion: turn?.row.cliVersion,
      accessMode: "gateway",
      chargedUsd: charges.size > 1 ? null : charges.values().next().value ?? null,
      ...(ambiguousCoverage ? { reconciliation: ownershipConflict ? "ownership-conflict" : "turn-coverage" } : {}),
    };
    const sessionKeys = [...new Set(copies.flatMap(({ raw }) => sessionKeyOf(raw) ?? []))];
    if (sessionKeys.length) receiptSessions.set(request, sessionKeys);
    if (turn) {
      const requests = requestsByTurn.get(turn) ?? [];
      requests.push(request);
      requestsByTurn.set(turn, requests);
    }
    rows.push(request);
  }

  for (const turn of turns) {
    if (!inRange(turn.time)) continue;
    const outstanding = outstandingTurn(turn.row, requestsByTurn.get(turn) ?? []);
    if (outstanding) {
      rows.push({ ...outstanding, requestSource: "turn", linkedThread: true,
        billingMode: outstanding.billingMode ?? "unknown", chargedUsd: outstanding.chargedUsd ?? null });
    }
  }
  rows.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
  return { rows, turns: turns.filter(turn => inRange(turn.time)).map(turn => turn.row), corruptLines };
}
