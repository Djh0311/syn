import fs from "node:fs";
import { join } from "node:path";
import { turnCoverage, turnTokenCount, uncachedTurnInput } from "../../shared/usageTokens";
import { publicField } from "../../infra/gateway/publicField";
import type { ThreadRecord } from "../../shared/protocol";
import { loadRates } from "./pricing";
import {
  callIdOf, commonReceiptIds, gatewayRow, hashSession, knownBillingMode, readCachedDirectRows, readTurnLedgerFiles, sessionKeyOf,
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

const chargedUsdOf = (raw: unknown) =>
  typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : null;
const receiptSessions = new WeakMap<LedgerRow, string[]>();
export const requestSessionKeys = (row: LedgerRow) => receiptSessions.get(row);
const LEGACY_RETRY_ALIAS_RE = /^(.+)-r([2-9]|[1-9]\d+)$/;
const NESTED_ATTEMPT_SUFFIX_RE = /:attempt:\d+$/;

function baseReceiptId(id: string): string {
  return id.replace(NESTED_ATTEMPT_SUFFIX_RE, "");
}

function hasMissingTurnReceipt(
  turn: LedgerRow,
  requests: readonly LedgerRow[],
  unobservedCallIds: ReadonlySet<string>,
): boolean {
  const matchedIds = new Set<string>(unobservedCallIds);
  for (const request of requests) {
    matchedIds.add(request.id);
    for (const id of commonReceiptIds(request)) matchedIds.add(id);
  }
  return commonReceiptIds(turn).some((id) => {
    if (matchedIds.has(id)) return false;
    const retryAlias = LEGACY_RETRY_ALIAS_RE.exec(id);
    if (retryAlias && matchedIds.has(retryAlias[1]!)) return false;
    return true;
  });
}

function hasIncompleteAttempts(requests: readonly LedgerRow[]): boolean {
  const byBaseId = new Map<string, number>();
  const hasNestedForBase = new Set<string>();
  for (const request of requests) {
    const base = baseReceiptId(request.id);
    byBaseId.set(base, (byBaseId.get(base) ?? 0) + 1);
    if (request.nestedAttempt) hasNestedForBase.add(base);
  }
  return requests.some((request) => {
    const expected = request.upstreamAttempt ?? 1;
    if (expected <= 1) return false;
    const base = baseReceiptId(request.id);
    if (hasNestedForBase.has(base)) {
      return expected > (byBaseId.get(base) ?? 0);
    }
    const ids = commonReceiptIds(request);
    const sameGroup = requests.filter(
      (other) => other === request || ids.some((id) => commonReceiptIds(other).includes(id)),
    ).length;
    return expected > sameGroup;
  });
}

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

function outstandingTurn(turn: LedgerRow, requests: LedgerRow[], unobservedCallIds: ReadonlySet<string>) {
  if (requests.length === 0) return { ...turn };
  if (turnCoverage(turn) === "missing") return;
  const missingReceipt = hasMissingTurnReceipt(turn, requests, unobservedCallIds);
  const first = requests[0]!;
  if (requests.length === 1 && !missingReceipt && (first.upstreamAttempt ?? 1) === 1 && fillUniqueReceipt(first, turn)) return;
  const amounts = requests.map(turnTokenCount);
  const measured = amounts.reduce<number>((sum, n) => sum + (n ?? 0), 0);
  const incomplete = missingReceipt || amounts.some(n => n === null) || hasIncompleteAttempts(requests);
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
    for (const id of commonReceiptIds(row)) add(byCall, id, turn);
    add(byRun, row.id, turn);
    add(byTurn, row.turnId, turn);
  }

  let corruptLines = turnCorruptLines;
  const receipts = new Map<string, Candidate[]>();
  const unobservedCallIds = new Set<string>();
  function addReceipt(id: string, candidate: Candidate) {
    if (!inRange(candidate.time)) return;
    if (candidate.raw.requestObserved === false) {
      unobservedCallIds.add(id);
      if (candidate.callId) unobservedCallIds.add(candidate.callId);
      if (candidate.raw.requestId) unobservedCallIds.add(candidate.raw.requestId);
      return;
    }
    const copies = receipts.get(id);
    if (copies) copies.push(candidate);
    else receipts.set(id, [candidate]);
  }
  for (const file of gatewayUsageFiles(dir, start, now)) {
    const loaded = readCachedDirectRows(file);
    corruptLines += loaded.corruptLines;
    for (const candidate of loaded.rows) {
      // Distinguish distinct gateway executions even when caller retries reuse the same requestId.
      const id =
        callIdOf(candidate.raw.gatewayExecutionId) ??
        callIdOf(candidate.raw.synCallId) ??
        callIdOf(candidate.raw.requestId) ??
        candidate.callId;
      addReceipt(id, candidate);
      if (Array.isArray(candidate.raw.upstreamAttempts)) {
        for (const [index, attempt] of candidate.raw.upstreamAttempts.entries()) {
          if (!attempt || typeof attempt !== "object" || !Number.isFinite(Date.parse(attempt.t))) continue;
          const { t, provider, account, accountKey, upstreamModel, status, billingMode, usage, chargedUsd, effort,
            upstreamReceiptId, upstreamReceiptIds } = attempt;
          addReceipt(`${id}:attempt:${index + 1}`, { ...candidate, time: Date.parse(t), raw: {
            ...candidate.raw, provider, account, accountKey, upstreamModel, status, billingMode, usage, effort,
            chargedUsd, complete: false, unitPrice: undefined, upstreamReceiptId, upstreamReceiptIds, nestedAttempt: true,
            upstreamAttempt: index + 1, attempts: index + 1,
          } });
        }
      }
    }
  }

  // Copies and retry attempts share attribution, while each billed attempt keeps its own row.
  // Only explicit common IDs connect families; a shared session is never a request identity.
  const families = new Map<string, Set<Candidate>>();
  const familyById = new Map<string, Set<Candidate>>();
  for (const [id, copies] of receipts) {
    const ids = [...new Set(copies.flatMap(copy => commonReceiptIds(copy.raw)))];
    const connected = new Set(ids.flatMap(key => familyById.get(key) ? [familyById.get(key)!] : []));
    const family = connected.values().next().value ?? new Set<Candidate>();
    for (const other of connected) {
      if (other === family) continue;
      for (const copy of other) family.add(copy);
      for (const [key, value] of familyById) if (value === other) familyById.set(key, family);
      for (const [key, value] of families) if (value === other) families.set(key, family);
    }
    for (const copy of copies) family.add(copy);
    for (const key of ids) familyById.set(key, family);
    families.set(id, family);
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
    const family = families.get(id) ?? new Set(copies);
    const strongMatches = [...family].flatMap(copy => [
      ...commonReceiptIds(copy.raw).map(key => byCall.get(key)),
      byRun.get(callIdOf(copy.raw.runId) ?? copy.callId),
    ]).filter((matches): matches is Set<Turn> => !!matches?.size);
    const matches = strongMatches.length ? strongMatches : [...family].flatMap(copy =>
      copy.turnId && !callIdOf(copy.raw.runId) ? [byTurn.get(copy.turnId)] : []);
    for (const matched of matches) {
      for (const turn of matched ?? []) {
        possibleTurns.add(turn);
        addOwner({ ...threadIndex.get(turn.row.threadId), threadId: turn.row.threadId, projectId: turn.row.projectId });
        if (matched?.size === 1) exactTurns.add(turn);
      }
    }
    for (const copy of family) {
      const knownThread = threadIndex.get(callIdOf(copy.raw.threadId) ?? "");
      if (knownThread) addOwner(knownThread);
    }
    let best: LedgerRow | undefined;
    let bestScore = -1;
    const charges = new Set<number>();
    for (const copy of copies) {
      const charge = chargedUsdOf(copy.raw.chargedUsd);
      if (charge !== null) charges.add(charge);
      const row = gatewayRow(copy.raw, copy.time, id, price);
      if (!row) continue;
      const score = Number(row.totalTokens !== null) * 8 + [row.inputTokens, row.outputTokens,
        row.cacheReadTokens, row.cacheWriteTokens, row.reasoningTokens].filter(n => n !== null).length;
      if (score > bestScore) {
        const accountKey = callIdOf(copy.raw.accountKey);
        const attempt = copy.raw.upstreamAttempt ?? copy.raw.attempts;
        best = { ...row, callId: copy.callId,
          ...(accountKey ? { account: accountKey, accountAlias: publicField(copy.raw.account) } : {}),
          upstreamReceiptId: callIdOf(copy.raw.upstreamReceiptId),
          synCallId: callIdOf(copy.raw.synCallId) ?? copy.callId,
          upstreamAttempt: Number.isSafeInteger(attempt) && attempt > 0 ? attempt : undefined,
          nestedAttempt: copy.raw.nestedAttempt === true,
          status: copy.raw.complete === false ? "error" : row.status,
        };
        bestScore = score;
      }
    }
    if (!best) continue;
    const knownCopyModes = new Set(
      copies
        .map(copy => gatewayRow(copy.raw, copy.time, id, price)?.billingMode ?? "unknown")
        .filter(mode => mode !== "unknown"),
    );
    best.billingMode = knownCopyModes.size === 1 ? knownBillingMode([...knownCopyModes][0]) : "unknown";
    if (owners.size === 0) {
      for (const { raw } of family) {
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
    const sessionKeys = [...new Set([...family].flatMap(({ raw }) => sessionKeyOf(raw) ?? []))];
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
    const requests = requestsByTurn.get(turn) ?? [];
    if (requests.length) {
      const modes = new Set(requests.map(request => request.billingMode ?? "unknown"));
      const missing = hasMissingTurnReceipt(turn.row, requests, unobservedCallIds);
      const incompleteAttempts = hasIncompleteAttempts(requests);
      turn.row.billingMode = !missing && !incompleteAttempts && modes.size === 1 ? knownBillingMode([...modes][0]) : "unknown";
    }
    const outstanding = outstandingTurn(turn.row, requests, unobservedCallIds);
    if (outstanding) {
      rows.push({ ...outstanding, requestSource: "turn", linkedThread: true,
        billingMode: outstanding.billingMode ?? "unknown", chargedUsd: outstanding.chargedUsd ?? null });
    }
  }
  rows.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
  return { rows, turns: turns.filter(turn => inRange(turn.time)).map(turn => turn.row), corruptLines };
}

export interface PureLaborTurnSummary {
  windowStart: string;
  windowEnd: string;
  windowHours: number;
  totalTurns: number;
  completedTurns: number;
  completionRate: number | null;
  lastSuccessAt: string | null;
  terminalBreakdown: {
    ok: number;
    streamDisconnected: number;
    poolExhausted: number;
    secretBlocked: number;
    clientCancelled: {
      total: number;
      userStopped: number;
      callerTimeout: number;
      unknown: number;
    };
    otherError: number;
  };
}

const PURE_LABOR_MARKER_RE = /pure[-_]labor/i;
const STREAM_ERROR_CODES = new Set([
  "stream_error",
  "stream_aborted",
  "stream_truncated",
  "stream_interrupted",
  "stream_idle_timeout",
  "upstream_stream_error",
]);
const USER_STOPPED_RE = /^(?:user[-_]?stopped|user[-_]?cancel(?:led)?|manual[-_]?stop|owner[-_]?stopped)$/i;
const CALLER_TIMEOUT_RE = /^(?:caller[-_]?timeout|client[-_]?timeout|wait[-_]?timeout|deadline[-_]?exceeded)$/i;
const TIMEOUT_TEXT_RE = /idle[\s_-]*timeout|timed[\s_-]*out|timeout\s+waiting|deadline[\s_-]*exceeded/i;
const SAFE_THREAD_ID_RE = /^[a-f0-9-]{8,64}$/i;

function isPureLaborTurnRow(row: LedgerRow): boolean {
  return (
    (typeof row.model === "string" && PURE_LABOR_MARKER_RE.test(row.model)) ||
    (typeof row.accountWhy === "string" && PURE_LABOR_MARKER_RE.test(row.accountWhy))
  );
}

interface ThreadTurnBounds {
  prevTurnEndMs?: number;
  nextTurnStartMs?: number;
}

function readThreadTurnTimeoutHint(dir: string, turn: Turn, bounds?: ThreadTurnBounds): boolean {
  const threadId = turn.row.threadId;
  if (!SAFE_THREAD_ID_RE.test(threadId)) return false;
  const file = join(dir, "threads", `${threadId}.jsonl`);
  let rawText = "";
  try {
    const stat = fs.statSync(file);
    const bytes = Math.min(stat.size, 65_536);
    if (bytes <= 0) return false;
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(bytes);
      fs.readSync(fd, buf, 0, bytes, stat.size - bytes);
      rawText = buf.toString("utf8");
      if (stat.size > bytes) {
        const firstNl = rawText.indexOf("\n");
        rawText = firstNl >= 0 ? rawText.slice(firstNl + 1) : "";
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }

  const entries: Record<string, unknown>[] = [];
  for (const line of rawText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        entries.push(parsed as Record<string, unknown>);
      }
    } catch (err) {
      void (err instanceof Error ? err.message : "");
      continue;
    }
  }
  if (!entries.length) return false;

  const targetIds = new Set<string>(
    [turn.row.id, turn.row.turnId, turn.row.callId, ...(turn.row.callIds ?? [])].filter(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    ),
  );
  const turnEndMs = turn.time;
  const durationMs =
    typeof turn.row.durationMs === "number" && Number.isFinite(turn.row.durationMs) && turn.row.durationMs >= 0
      ? Math.min(turn.row.durationMs, 30 * 60 * 1000)
      : 0;
  const turnStartMs = turnEndMs - durationMs - 5_000;
  const windowEndMs = turnEndMs + 15_000;

  let nextUserMs: number | undefined;
  for (const rec of entries) {
    if (rec.type !== "user") continue;
    const ts = typeof rec.createdAt === "string" ? Date.parse(rec.createdAt) : Number.NaN;
    if (Number.isFinite(ts) && ts > turnEndMs - 1_000) {
      if (nextUserMs === undefined || ts < nextUserMs) nextUserMs = ts;
    }
  }

  const effectiveStartMs = Math.max(
    turnStartMs,
    bounds?.prevTurnEndMs !== undefined ? bounds.prevTurnEndMs + 1 : -Infinity,
  );
  const effectiveEndMs = Math.min(
    windowEndMs,
    nextUserMs ?? Infinity,
    bounds?.nextTurnStartMs ?? Infinity,
  );

  for (const rec of entries) {
    const recType = typeof rec.type === "string" ? rec.type : "";
    const recStatus = typeof rec.status === "string" ? rec.status : "";
    if (recType === "user" || recType === "thought" || recType === "tool_call") continue;
    if (recType !== "assistant" && recType !== "system_error" && recStatus !== "error" && recStatus !== "cancelled") {
      continue;
    }
    const text = [rec.text, rec.message, rec.error]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .join("\n");
    if (!text || !TIMEOUT_TEXT_RE.test(text)) continue;

    const usageObj =
      rec.turnUsage && typeof rec.turnUsage === "object" && !Array.isArray(rec.turnUsage)
        ? (rec.turnUsage as Record<string, unknown>)
        : undefined;
    const recIds = [
      rec.runId,
      rec.turnId,
      rec.callId,
      usageObj?.id,
      usageObj?.turnId,
      usageObj?.callId,
    ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);

    if (recIds.length > 0) {
      if (recIds.some((id) => targetIds.has(id))) return true;
      continue;
    }

    const recTime = typeof rec.createdAt === "string" ? Date.parse(rec.createdAt) : Number.NaN;
    if (!Number.isFinite(recTime)) continue;
    if (recTime >= effectiveStartMs && recTime <= effectiveEndMs) return true;
  }
  return false;
}

function classifyClientCancelSubReason(
  dir: string,
  turn: Turn,
  lastReq?: Candidate,
  bounds?: ThreadTurnBounds,
): "userStopped" | "callerTimeout" | "unknown" {
  const candidates = [
    turn.cancelReason,
    lastReq?.raw.cancelReason,
    lastReq?.raw.abortReason,
    turn.errorCode,
    lastReq?.raw.errorCode,
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  for (const val of candidates) {
    const trimmed = val.trim();
    if (USER_STOPPED_RE.test(trimmed)) return "userStopped";
    if (CALLER_TIMEOUT_RE.test(trimmed)) return "callerTimeout";
  }
  const textCandidates = [turn.error, lastReq?.raw.error].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  for (const text of textCandidates) {
    if (TIMEOUT_TEXT_RE.test(text)) return "callerTimeout";
  }
  if (readThreadTurnTimeoutHint(dir, turn, bounds)) return "callerTimeout";
  return "unknown";
}

/**
 * Pure read-only aggregation of pure-labor turn completion rate and last-request terminal breakdown
 * over existing `turns-*.jsonl` + `account-gateway/usage.jsonl` (0 new tables).
 */
export function readPureLaborTurnSummary(dir: string, now = Date.now(), lookbackDays = 7): PureLaborTurnSummary {
  const start = now - lookbackDays * day;
  const { turns } = readTurnLedgerFiles(dir, start, now);
  const inRange = (time: number) => time >= start && time < now;
  const plTurns = turns.filter((turn) => inRange(turn.time) && isPureLaborTurnRow(turn.row));

  const byCall = new Map<string, Set<Turn>>();
  const byRun = new Map<string, Set<Turn>>();
  const byTurn = new Map<string, Set<Turn>>();
  for (const turn of plTurns) {
    for (const id of commonReceiptIds(turn.row)) {
      add(byCall, id, turn);
      const retryAlias = LEGACY_RETRY_ALIAS_RE.exec(id);
      if (retryAlias) add(byCall, retryAlias[1], turn);
    }
    add(byRun, turn.row.id, turn);
    add(byTurn, turn.row.turnId, turn);
  }

  const lastRequestByTurn = new Map<Turn, { candidate: Candidate; order: number }>();
  let order = 0;
  for (const file of gatewayUsageFiles(dir, start, now)) {
    const loaded = readCachedDirectRows(file);
    for (const candidate of loaded.rows) {
      if (!inRange(candidate.time)) continue;
      const raw = candidate.raw;
      const matchedTurns = new Set<Turn>();
      for (const key of commonReceiptIds(raw)) {
        for (const t of byCall.get(key) ?? []) matchedTurns.add(t);
      }
      const execId = callIdOf(raw.gatewayExecutionId);
      if (execId) {
        for (const t of byCall.get(execId) ?? []) matchedTurns.add(t);
      }
      const runId = callIdOf(raw.runId) ?? candidate.callId;
      for (const t of byRun.get(runId) ?? []) matchedTurns.add(t);
      if (!matchedTurns.size && candidate.turnId && !callIdOf(raw.runId)) {
        for (const t of byTurn.get(candidate.turnId) ?? []) matchedTurns.add(t);
      }
      const seq = order++;
      for (const turn of matchedTurns) {
        const prev = lastRequestByTurn.get(turn);
        if (!prev || candidate.time > prev.candidate.time || (candidate.time === prev.candidate.time && seq > prev.order)) {
          lastRequestByTurn.set(turn, { candidate, order: seq });
        }
      }
    }
  }

  let completedTurns = 0;
  let lastSuccessMs = -Infinity;
  let lastSuccessAt: string | null = null;
  const terminalBreakdown = {
    ok: 0,
    streamDisconnected: 0,
    poolExhausted: 0,
    secretBlocked: 0,
    clientCancelled: { total: 0, userStopped: 0, callerTimeout: 0, unknown: 0 },
    otherError: 0,
  };

  const boundsByTurn = new Map<Turn, ThreadTurnBounds>();
  const turnsByThread = new Map<string, Turn[]>();
  for (const t of turns) {
    if (!inRange(t.time)) continue;
    const list = turnsByThread.get(t.row.threadId) ?? [];
    list.push(t);
    turnsByThread.set(t.row.threadId, list);
  }
  for (const list of turnsByThread.values()) {
    list.sort((a, b) => a.time - b.time);
    for (let i = 0; i < list.length; i++) {
      const cur = list[i]!;
      const prev = i > 0 ? list[i - 1] : undefined;
      const next = i + 1 < list.length ? list[i + 1] : undefined;
      const nextDur =
        next && typeof next.row.durationMs === "number" && Number.isFinite(next.row.durationMs) && next.row.durationMs >= 0
          ? Math.min(next.row.durationMs, 30 * 60 * 1000)
          : 0;
      boundsByTurn.set(cur, {
        ...(prev && prev.time < cur.time ? { prevTurnEndMs: prev.time } : {}),
        ...(next && next.time > cur.time ? { nextTurnStartMs: next.time - nextDur - 1_000 } : {}),
      });
    }
  }

  for (const turn of plTurns) {
    if (turn.row.status === "ok") {
      completedTurns++;
      terminalBreakdown.ok++;
      if (turn.time > lastSuccessMs) {
        lastSuccessMs = turn.time;
        lastSuccessAt = turn.row.recordedAt;
      }
      continue;
    }
    const lastReq = lastRequestByTurn.get(turn)?.candidate;
    const raw = lastReq?.raw;
    const reqStatus = typeof raw?.status === "number" ? raw.status : undefined;
    const reqWhy = typeof raw?.why === "string" ? raw.why : "";
    const reqErrorCode = typeof raw?.errorCode === "string" ? raw.errorCode.toLowerCase() : "";
    const reqError = typeof raw?.error === "string" ? raw.error : "";
    const turnWhy = turn.row.accountWhy ?? "";
    const turnStatus = turn.row.status.toLowerCase();

    if (
      reqWhy === "pure-labor-secret-blocked" ||
      reqErrorCode === "pure_labor_secret_blocked" ||
      turnWhy === "pure-labor-secret-blocked"
    ) {
      terminalBreakdown.secretBlocked++;
    } else if (
      reqWhy === "pure-labor-exhausted" ||
      reqErrorCode === "pure_labor_exhausted" ||
      turnWhy === "pure-labor-exhausted"
    ) {
      terminalBreakdown.poolExhausted++;
    } else if (
      reqStatus === 499 ||
      reqErrorCode === "client_aborted" ||
      raw?.clientCancelled === true ||
      turnStatus === "cancelled" ||
      turnStatus === "aborted" ||
      Boolean(turn.cancelReason || raw?.cancelReason || raw?.abortReason)
    ) {
      terminalBreakdown.clientCancelled.total++;
      const sub = classifyClientCancelSubReason(dir, turn, lastReq, boundsByTurn.get(turn));
      terminalBreakdown.clientCancelled[sub]++;
    } else if (
      STREAM_ERROR_CODES.has(reqErrorCode) ||
      (reqStatus === 502 && /stream|disconnect|interrupt|truncat|eof|reset/i.test(reqError))
    ) {
      terminalBreakdown.streamDisconnected++;
    } else {
      terminalBreakdown.otherError++;
    }
  }

  const totalTurns = plTurns.length;
  return {
    windowStart: new Date(start).toISOString(),
    windowEnd: new Date(now).toISOString(),
    windowHours: lookbackDays * 24,
    totalTurns,
    completedTurns,
    completionRate: totalTurns > 0 ? Number((completedTurns / totalTurns).toFixed(4)) : null,
    lastSuccessAt,
    terminalBreakdown,
  };
}
