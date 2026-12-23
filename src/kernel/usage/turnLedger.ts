import { sumTurnTokens, tokensByEntryAccount } from "./ledgerTokens";
import { turnTokenCount } from "../../shared/usageTokens";
import { createHash } from "node:crypto";
import { codexParts } from "./parsers";
import { computeNextDueDate } from "../memory/renewals";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { FileProjectionCache } from "../../infra/fileProjectionCache";
import { TurnUsageRecord, type RenewalItem } from "../../shared/protocol";
import { directory, type Row } from "../../infra/gateway/storage";
import { createModuleStorage } from "../../infra/gateway/moduleStorage";
import { withModuleFileLock } from "../moduleHost";
import { publicField } from "../../infra/gateway/publicField";

const DEFAULT_CNY_PER_USD = 7.2;
const TURN_LEDGER_RETENTION_MONTHS = 12;
import { loadRates } from "./pricing";
import type { z } from "zod";
import type { RouteAttribution } from "../../shared/protocol";

type TurnContext = Pick<
  TurnUsageRecord,
  "id" | "threadId" | "projectId" | "entryId" | "model" | "effort" | "status" | "durationMs" | "retryCount"
> &
  Partial<Pick<TurnUsageRecord, "roomId" | "roundId" | "memberId" | "machineId" | "retryRelation">> & {
    roomAccount?: string | null;
  };
export function meterIdentity(event: Row): string | undefined {
  const session = event.session ?? event.session_id;
  const step = event.step ?? event.step_index;
  const key =
    typeof event.measurementKey === "string" && event.measurementKey.trim()
      ? ["meter", event.measurementKey]
      : typeof session === "string" && session && Number.isSafeInteger(step) && step >= 0
        ? ["step", session, step]
        : null;
  if (key) return createHash("sha256").update(JSON.stringify(key)).digest("hex");
}
export function turnPrice(model?: string | null, file?: string) {
  const rate = model && loadRates(file)(model);
  return rate ? { ...rate, capturedAt: new Date().toISOString() } : null;
}
export const callIdOf = (id: unknown) => typeof id === "string" && /^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(id) && publicField(id) === id
  ? id : undefined;
export const hashSession = (id: unknown) => typeof id === "string" && id.length > 0 && id.length <= 512
  ? createHash("sha256").update(id).digest("hex") : undefined;
export const sessionKeyOf = (row: Row) => typeof row.sessionKey === "string" && /^[a-f0-9]{64}$/.test(row.sessionKey)
  ? row.sessionKey : hashSession(row.sessionId ?? row.session_id ?? row.session);
const tokenCount = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
const callIdsOf = (ids: unknown) => Array.isArray(ids) ? [...new Set(ids.flatMap(id => callIdOf(id) ?? []))] : [];
type Correlation = { turnId?: string; callIds?: string[] } &
  Pick<TurnUsageRecord, "synCallId" | "requestId" | "requestIds" | "upstreamReceiptId" | "upstreamReceiptIds">;
export type LedgerRow = TurnUsageRecord & Correlation & { source?: "account-gateway"; callId?: string; ownershipConflict?: boolean; nestedAttempt?: boolean };

export function commonReceiptIds(row: Row): string[] {
  return callIdsOf([row.synCallId, row.callId, row.requestId, ...callIdsOf(row.callIds), ...callIdsOf(row.requestIds)]);
}

function publicReceiptFields(row: Row) {
  const requestIds = callIdsOf(row.requestIds);
  const upstreamReceiptIds = callIdsOf([row.upstreamReceiptId, ...callIdsOf(row.upstreamReceiptIds)]);
  return {
    synCallId: callIdOf(row.synCallId), requestId: callIdOf(row.requestId),
    requestIds: requestIds.length ? requestIds : undefined,
    upstreamReceiptId: callIdOf(row.upstreamReceiptId),
    upstreamReceiptIds: upstreamReceiptIds.length ? upstreamReceiptIds : undefined,
  };
}

function correlationOf(turnId: unknown, ids: unknown): Correlation {
  const publicTurnId = callIdOf(turnId);
  const callIds = callIdsOf(ids);
  return { ...(publicTurnId ? { turnId: publicTurnId } : {}), ...(callIds.length ? { callIds } : {}) };
}

export function recordTurn(
  dir: string,
  ctx: TurnContext & Correlation,
  route: z.infer<typeof RouteAttribution> | undefined,
  usage: Row = {},
  priceFile?: string,
  priceSnapshot?: ReturnType<typeof turnPrice>,
) {
  const recordedAt = new Date().toISOString();
  const channel = (...names: string[]) => {
    for (const key of names)
      if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) return Number(usage[key]);
    return null;
  };
  const rawInput = channel("inputTokens", "input_tokens"),
    outputTokens = channel("outputTokens", "output_tokens"),
    cacheReadTokens = channel(
      "cacheReadTokens",
      "cachedReadTokens",
      "cacheReadInputTokens",
      "cache_read_input_tokens",
      "cached_input_tokens",
    ),
    cacheWriteTokens = channel(
      "cacheWriteTokens",
      "cachedWriteTokens",
      "cacheCreationInputTokens",
      "cache_creation_input_tokens",
      "cache_write_input_tokens",
    ),
    reasoningTokens = channel("reasoningTokens", "thoughtTokens", "reasoning_output_tokens"),
    totalTokens = channel("totalTokens", "total_tokens");
  const cache = (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  const isOpenCode = /^opencode(?:$|[:-])/i.test(ctx.entryId);
  const isOmp = /^omp(?:$|[:-])/i.test(ctx.entryId);
  // Both ACP adapters omit zero-value cache fields on complete replies. OpenCode
  // reports reasoning separately, whereas OMP already includes it in output.
  const nativeOutput = outputTokens == null ? null : outputTokens + (isOpenCode ? (reasoningTokens ?? 0) : 0);
  const nativeComplete = (isOpenCode || isOmp) && rawInput != null && nativeOutput != null &&
    totalTokens === rawInput + nativeOutput + cache;
  let inputTokens = rawInput;
  let billedOutput = outputTokens;
  if (nativeComplete || ((isOpenCode || isOmp) && totalTokens === null)) {
    billedOutput = nativeOutput;
  } else if (rawInput !== null && outputTokens !== null) {
    if ("cached_input_tokens" in usage || "cache_write_input_tokens" in usage) {
      inputTokens = codexParts(usage)?.uncachedInputTokens ?? null;
    } else if (totalTokens !== null) {
      const sum = rawInput + outputTokens;
      if (totalTokens === sum && cache <= rawInput) inputTokens = rawInput - cache;
      else if (totalTokens === sum + cache) inputTokens = rawInput;
      else if (
        ["agy", "antigravity"].includes(ctx.entryId) &&
        totalTokens === sum + (reasoningTokens ?? 0) &&
        cache <= rawInput
      ) {
        inputTokens = rawInput - cache;
        billedOutput = outputTokens + (reasoningTokens ?? 0);
      } else inputTokens = null;
    } else if (
      cache &&
      !(
        "cache_read_input_tokens" in usage ||
        "cache_creation_input_tokens" in usage ||
        ctx.entryId === "claude"
      )
    ) {
      inputTokens = null;
    }
  }
  const model = publicField(ctx.model),
    price = priceSnapshot === undefined ? turnPrice(model, priceFile) : priceSnapshot;
  const estimatedUsd =
    price && inputTokens !== null && billedOutput !== null
      ? (inputTokens * price.inputPerM +
          billedOutput * price.outputPerM +
          (cacheReadTokens ?? 0) * price.cacheReadPerM +
          (cacheWriteTokens ?? 0) * price.cacheWritePerM) /
        1e6
      : null;
  const { roomAccount, ...turnCtx } = ctx;
  const resolvedAccount = publicField(route?.account) ?? publicField(roomAccount);
  const optField = (value: unknown) => publicField(value) ?? undefined;
  const roomId = optField(turnCtx.roomId);
  const roundId = optField(turnCtx.roundId);
  const memberId = optField(turnCtx.memberId);
  const machineId = optField(turnCtx.machineId);
  const retryRelation = optField(turnCtx.retryRelation);
  const record = TurnUsageRecord.parse({
    ...turnCtx,
    ...publicReceiptFields({ ...usage, ...turnCtx,
      synCallId: ctx.synCallId ?? usage.synCallId, requestId: ctx.requestId ?? usage.requestId,
      requestIds: [...(ctx.requestIds ?? []), ...callIdsOf(usage.requestIds)],
      upstreamReceiptIds: [...(ctx.upstreamReceiptIds ?? []), ...callIdsOf(usage.upstreamReceiptIds)],
    }),
    id: publicField(turnCtx.id),
    threadId: publicField(turnCtx.threadId),
    projectId: publicField(turnCtx.projectId),
    entryId: publicField(turnCtx.entryId),
    effort: publicField(turnCtx.effort),
    model,
    recordedAt,
    meterIdentity: meterIdentity(usage),
    provider: publicField(route?.source) ?? turnCtx.entryId,
    account: resolvedAccount,
    accountAlias: publicField(route?.alias),
    accountWhy:
      publicField(route?.why) ??
      (!resolvedAccount && ["agy", "codex", "lenny"].includes(turnCtx.entryId) ? "未能确认实际账号" : null),
    routeSource: publicField(route?.source),
    failoverFrom: publicField(route?.failoverFrom),
    cliVersion: publicField(route?.cliVersion),
    accessMode: publicField(route?.accessMode),
    inputTokens, inputScope: "uncached",
    outputTokens: billedOutput,
    cacheReadTokens: nativeComplete ? cacheReadTokens ?? 0 : cacheReadTokens,
    cacheWriteTokens: nativeComplete ? cacheWriteTokens ?? 0 : cacheWriteTokens,
    reasoningTokens,
    totalTokens,
    usageStatus: estimatedUsd === null ? "unknown" : usage.estimated === true ? "estimated" : "measured",
    unitPrice: price,
    estimatedUsd,
    ...(roomId ? { roomId } : {}),
    ...(roundId ? { roundId } : {}),
    ...(memberId ? { memberId } : {}),
    ...(machineId ? { machineId } : {}),
    ...(retryRelation ? { retryRelation } : {}),
  });
  const root = join(dir, "modules/usage");
  directory(root);
  const callId = callIdOf(usage.callId ?? usage.call_id);
  const sessionKey = sessionKeyOf(usage);
  const correlated = { ...record, ...correlationOf(ctx.turnId ?? usage.turnId, [...(ctx.callIds ?? []), ...callIdsOf(usage.callIds)]) };
  const month = recordedAt.slice(0, 7);
  const fileName = "turns-" + month + ".jsonl";
  const storage = createModuleStorage(dir, "usage");
  withModuleFileLock(storage, `${fileName}.lock`, () => {
    fs.appendFileSync(join(root, fileName), JSON.stringify({ ...correlated, callId, sessionKey }) + "\n", {
      mode: 0o600,
    });
    const cutoffDate = new Date();
    cutoffDate.setUTCMonth(cutoffDate.getUTCMonth() - TURN_LEDGER_RETENTION_MONTHS);
    const cutoffMonth = cutoffDate.toISOString().slice(0, 7);
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const m = /^turns-(\d{4}-\d{2})\.jsonl$/.exec(entry.name);
      if (m && m[1]! < cutoffMonth) {
        fs.rmSync(join(root, entry.name), { force: true });
      }
    }
  });
  return correlated;
}
type CachedTurnRow = {
  row: LedgerRow;
  time: number;
  sessionKey: string | undefined;
};
type CachedDirectRow = {
  raw: Row;
  callId: string;
  time: number;
  turnId: string | undefined;
};

const turnFileCache = new FileProjectionCache<{ rows: CachedTurnRow[]; corruptLines: number }>({
  maxEntries: 24,
  freeze: false,
  rejectSymlink: false,
});
const directUsageCache = new FileProjectionCache<{ rows: CachedDirectRow[]; corruptLines: number }>({
  maxEntries: 100,
  freeze: false,
  rejectSymlink: true,
});
const sessionKeysCache = new Map<string, { stamp: string; keys: Map<string, string> }>();
const lastCorruptLedgerCounts = new Map<string, number>();
export function getLedgerCorruptLineCount(dir: string): number {
  return lastCorruptLedgerCounts.get(dir) ?? 0;
}

function parseJsonLinesFromBytes(bytes: Buffer): { rows: Row[]; corruptLines: number } {
  const parsedRows: Row[] = [];
  let corruptLines = 0;
  for (const line of bytes.toString("utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        parsedRows.push(value as Row);
      } else {
        corruptLines++;
      }
    } catch {
      corruptLines++;
    }
  }
  return { rows: parsedRows, corruptLines };
}

function readCachedTurnRows(filePath: string): { rows: CachedTurnRow[]; corruptLines: number } {
  try {
    return (
      turnFileCache.getOrProject(filePath, (bytes) => {
        const out: CachedTurnRow[] = [];
        const parsedBytes = parseJsonLinesFromBytes(bytes);
        let corruptLines = parsedBytes.corruptLines;
        for (const raw of parsedBytes.rows) {
          const parsed = TurnUsageRecord.safeParse({ ...raw, ...publicReceiptFields(raw) });
          const time = parsed.success ? Date.parse(parsed.data.recordedAt) : NaN;
          if (parsed.success && Number.isFinite(time)) {
            out.push({
              row: {
                ...parsed.data,
                ...correlationOf(raw.turnId, raw.callIds),
                callId: callIdOf(raw.callId ?? raw.call_id),
              },
              time,
              sessionKey: sessionKeyOf(raw),
            });
          } else {
            corruptLines++;
          }
        }
        return { rows: out, corruptLines };
      }) ?? { rows: [], corruptLines: 0 }
    );
  } catch {
    return { rows: [], corruptLines: 0 };
  }
}

export function readCachedDirectRows(filePath: string): { rows: CachedDirectRow[]; corruptLines: number } {
  try {
    return (
      directUsageCache.getOrProject(filePath, (bytes) => {
        const out: CachedDirectRow[] = [];
        const parsedBytes = parseJsonLinesFromBytes(bytes);
        let corruptLines = parsedBytes.corruptLines;
        for (const raw of parsedBytes.rows) {
          const callId = callIdOf(raw.callId) ?? callIdOf(raw.synCallId) ?? callIdOf(raw.requestId);
          const time = typeof raw.t === "string" ? Date.parse(raw.t) : NaN;
          if (callId && Number.isFinite(time)) {
            const { t, synCallId, requestId, requestIds, runId, turnId, threadId, sessionKey, sessionId, session_id, session,
              model, upstreamModel, provider, status, requestObserved, complete, usage, unitPrice, account, effort,
              accountKey, why, failoverFrom, durationMs, attempts, chargedUsd, billingMode, upstreamAttempt,
              upstreamAttempts, upstreamReceiptId, upstreamReceiptIds } = raw;
            out.push({ callId, time, turnId: callIdOf(turnId), raw: {
              t, callId, synCallId, requestId, requestIds, runId, turnId, threadId, sessionKey, sessionId, session_id, session,
              model, upstreamModel, provider, status, requestObserved, complete, usage, unitPrice, account, effort,
              accountKey, why, failoverFrom, durationMs, attempts, chargedUsd, billingMode, upstreamAttempt,
              upstreamAttempts, upstreamReceiptId, upstreamReceiptIds,
            } });
          } else {
            corruptLines++;
          }
        }
        return { rows: out, corruptLines };
      }) ?? { rows: [], corruptLines: 0 }
    );
  } catch {
    return { rows: [], corruptLines: 0 };
  }
}

function threadSessionKeys(dir: string) {
  const dbPath = join(dir, "kernel.sqlite");
  const stampOf = (target: string) => {
    try {
      const st = fs.statSync(target, { throwIfNoEntry: false });
      return st?.isFile() ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
    } catch {
      return "missing";
    }
  };
  const stamp = `${stampOf(dbPath)}|${stampOf(dbPath + "-wal")}`;
  const cached = sessionKeysCache.get(dir);
  if (cached && cached.stamp === stamp) return cached.keys;
  const keys = new Map<string, string>();
  try {
    // ACP's legacy rows only carry threadId. Use the existing Syn index
    // read-only to recover known sessions; never infer from timing alone.
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      for (const row of db.prepare("SELECT thread_id, acp_session_id FROM threads WHERE acp_session_id IS NOT NULL").iterate()) {
        const key = hashSession(row.acp_session_id);
        if (key && typeof row.thread_id === "string") keys.set(row.thread_id, key);
      }
    } finally { db.close(); }
  } catch { /* An offline/copied ledger may not include the optional index. */ }
  if (sessionKeysCache.size >= 16 && !sessionKeysCache.has(dir)) {
    const oldest = sessionKeysCache.keys().next().value;
    if (oldest !== undefined) sessionKeysCache.delete(oldest);
  }
  sessionKeysCache.set(dir, { stamp, keys });
  return keys;
}

export function gatewayRow(raw: Row, time: number, callId: string, fallbackPrice: (model: string) => ReturnType<typeof turnPrice>): LedgerRow | undefined {
  const recordedAt = new Date(time).toISOString();
  const model = publicField(raw.upstreamModel) ?? publicField(raw.model);
  const unitPrice = raw.unitPrice === undefined ? (model ? fallbackPrice(model) : null) : raw.unitPrice;
  const usage = raw.usage;
  const cacheReadTokens = tokenCount(usage?.cachedTokens);
  const cacheWriteTokens = tokenCount(usage?.cacheWriteTokens);
  const reasoningTokens = tokenCount(usage?.reasoningTokens);
  const toolUsePromptTokens = tokenCount(usage?.toolUsePromptTokens);
  const rawInput = tokenCount(usage?.inputTokens);
  const rawOutput = tokenCount(usage?.outputTokens);
  const totalTokens = tokenCount(usage?.totalTokens);
  // OpenAI prompt_tokens includes cache; Anthropic reports cache read/write separately;
  // Gemini reports promptTokenCount (incl. cached) + toolUsePromptTokenCount + candidatesTokenCount + thoughtsTokenCount.
  let inputTokens = rawInput;
  let outputTokens = rawOutput;
  const cached = cacheReadTokens ?? 0;
  const cacheWrite = cacheWriteTokens ?? 0;
  const reasoning = reasoningTokens ?? 0;
  const toolInput = toolUsePromptTokens ?? 0;
  const cache = cached + cacheWrite;
  if (usage?.totalTokens != null && totalTokens === null) {
    inputTokens = null;
  } else if (rawInput !== null && rawOutput !== null && totalTokens !== null) {
    const sum = rawInput + rawOutput;
    if (totalTokens === sum + reasoning + toolInput && cacheWrite === 0 && cached <= rawInput) {
      inputTokens = rawInput - cached + toolInput;
      outputTokens = rawOutput + reasoning;
    } else if (totalTokens === sum + cache + reasoning + toolInput) {
      inputTokens = rawInput + toolInput;
      outputTokens = rawOutput + reasoning;
    } else if (totalTokens === sum + toolInput && cacheWrite === 0 && cached <= rawInput) {
      inputTokens = rawInput - cached + toolInput;
    } else {
      inputTokens = null;
    }
  } else if (rawInput !== null && cacheReadTokens !== null && cacheWriteTokens === null) {
    inputTokens = rawInput >= cached ? rawInput - cached : null;
  }
  const provider = publicField(raw.provider);
  const parsed = TurnUsageRecord.safeParse({
    id: callId,
    ...publicReceiptFields(raw),
    threadId: publicField(raw.sessionId) ?? callId,
    projectId: "account-gateway",
    entryId: "account-gateway",
    recordedAt,
    model,
    provider: provider ?? "account-gateway",
    routeSource: provider,
    effort: publicField(raw.effort),
    account: publicField(raw.account),
    accountAlias: null,
    accountWhy: publicField(raw.why),
    failoverFrom: publicField(raw.failoverFrom),
    status: Number.isInteger(raw.status) && raw.status >= 200 && raw.status < 300 ? "ok" : "error",
    durationMs: tokenCount(raw.durationMs) ?? 0,
    retryCount: Math.max(0, (tokenCount(raw.attempts) ?? 1) - 1),
    inputTokens, inputScope: "uncached", outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens,
    usageStatus: "unknown",
    unitPrice,
    estimatedUsd: null,
  });
  if (!parsed.success) return;
  const price = parsed.data.unitPrice;
  const estimate = price && inputTokens !== null && outputTokens !== null && cacheReadTokens !== null
    ? (inputTokens * price.inputPerM +
        outputTokens * price.outputPerM +
        cacheReadTokens * price.cacheReadPerM +
        (cacheWriteTokens ?? 0) * price.cacheWritePerM) / 1e6
    : null;
  const cost = estimate !== null && Number.isFinite(estimate) && estimate >= 0 ? estimate : null;
  return { ...parsed.data, ...correlationOf(raw.turnId, undefined), source: "account-gateway", callId, estimatedUsd: cost, usageStatus: cost === null ? "unknown" : "measured" };
}

const duplicateMs = 5000;
const compareIsoDesc = (a: { recordedAt: string }, b: { recordedAt: string }) =>
  a.recordedAt > b.recordedAt ? -1 : a.recordedAt < b.recordedAt ? 1 : 0;
const canonicalModel = (value: unknown) => publicField(value)?.replace(/^(?:custom:magpie\/)?(?:lenny(?::model)?\/)?/, "").toLowerCase();
// An appended receipt can be replayed after reconnect. Group only by the same run,
// thread and attempt. Different ACP turns must never be matched by timestamp or token count.
export function ledgerReceiptKey(row: LedgerRow) {
  return JSON.stringify([row.entryId, row.threadId, row.id, row.turnId ?? null, row.retryCount]);
}

function distinctReceipts(turns: CachedTurnRow[]) {
  const index = new Map<string, CachedTurnRow>();
  const score = (row: LedgerRow) => Number(row.totalTokens != null) * 8 + [
    row.inputTokens, row.outputTokens, row.cacheReadTokens, row.cacheWriteTokens, row.reasoningTokens,
  ].filter(n => n != null).length;
  for (const turn of turns) {
    const key = ledgerReceiptKey(turn.row);
    const previous = index.get(key);
    if (!previous || score(turn.row) >= score(previous.row)) index.set(key, turn);
  }
  return [...index.values()];
}

export function readTurnLedgerFiles(dir: string, start: number, now: number) {
  const files = new Set(
    [start, now,
      ...Array.from({ length: Math.ceil((now - start) / (28 * 86400000)) }, (_, i) => start + i * 28 * 86400000),
    ].map((t) => new Date(t).toISOString().slice(0, 7)),
  );
  let corruptLines = 0;
  const turns = distinctReceipts([...files].flatMap((month) => {
    const loaded = readCachedTurnRows(join(dir, "modules/usage", "turns-" + month + ".jsonl"));
    corruptLines += loaded.corruptLines;
    return loaded.rows.filter((entry) => entry.time >= start && entry.time <= now);
  }));
  return { turns, corruptLines };
}

export function ledgerRows(dir: string, now = Date.now(), lookback = 31): LedgerRow[] {
  const start = now - lookback * 86400000;
  const { turns, corruptLines: turnCorruptLines } = readTurnLedgerFiles(dir, start - duplicateMs, now);
  let corruptLines = turnCorruptLines;
  const rows: LedgerRow[] = turns.filter((turn) => turn.time >= start).map(({ row }) => row);
  const loadedDirect = readCachedDirectRows(join(dir, "account-gateway", "usage.jsonl"));
  corruptLines += loadedDirect.corruptLines;
  lastCorruptLedgerCounts.set(dir, corruptLines);
  const direct = loadedDirect.rows.filter((entry) => entry.time >= start && entry.time <= now);
  if (!direct.length) return rows.sort(compareIsoDesc);
  // Deterministically retain a usage-bearing attempt over an earlier retry
  // with no reported usage, and never coalesce ACP rows with one another.
  direct.sort((a, b) => Number(!!b.raw.usage) - Number(!!a.raw.usage) || a.time - b.time);
  const byCallId = new Map<string, typeof turns[number]>();
  const byTurnId = new Map<string, typeof turns[number]>();
  for (const turn of turns) {
    const { id, turnId } = turn.row;
    for (const key of [id, ...commonReceiptIds(turn.row)]) byCallId.set(key, turn);
    if (turnId) byTurnId.set(turnId, turn);
  }
  let rates: ReturnType<typeof loadRates> | undefined;
  const price = (model: string) => {
    const rate = (rates ??= loadRates())(model);
    return rate ? { ...rate, capturedAt: new Date(now).toISOString() } : null;
  };
  const matched = new Set<CachedTurnRow>();
  const unique = new Map<string, CachedDirectRow>();
  const recovered = new Map<LedgerRow, LedgerRow[]>();
  function pair(turn: CachedTurnRow, candidate: CachedDirectRow) {
    matched.add(turn);
    unique.delete(candidate.callId);
    // A prompt with no counters establishes the user round, not a zero bill.
    if (turnTokenCount(turn.row) !== null) return;
    const receipt = gatewayRow(candidate.raw, candidate.time, candidate.callId, price);
    if (!receipt || turnTokenCount(receipt) === null) return;
    const list = recovered.get(turn.row) ?? [];
    list.push(receipt);
    recovered.set(turn.row, list);
  }
  for (const candidate of direct) {
    if (!unique.has(candidate.callId)) unique.set(candidate.callId, candidate);
  }
  for (const candidate of unique.values()) {
    // One user turn may include billed retries. An explicit run takes priority over the shared turn.
    const runId = callIdOf(candidate.raw.runId);
    const turn = commonReceiptIds(candidate.raw).map(id => byCallId.get(id)).find(Boolean) ??
      (runId ? byCallId.get(runId) : candidate.turnId ? byTurnId.get(candidate.turnId) : undefined);
    if (turn) pair(turn, candidate);
  }

  // Some adapters (including Pi) do not forward a prompt's turnId. Only
  // unmatched ACP rows may fall back to the one-to-one session/time match.
  const unmatched = turns.filter(turn => !matched.has(turn));
  const bySession = new Map<string, typeof turns>();
  const indexed = unmatched.length && [...unique.values()].some(({ raw }) => sessionKeyOf(raw))
    ? threadSessionKeys(dir) : undefined;
  for (const turn of unmatched) {
    const model = canonicalModel(turn.row.model);
    const provider = turn.row.provider;
    if (!model || !provider) continue;
    for (const session of new Set([turn.sessionKey, hashSession(turn.row.threadId), indexed?.get(turn.row.threadId)])) {
      if (!session) continue;
      const key = JSON.stringify([session, provider, model]);
      const entries = bySession.get(key) ?? [];
      entries.push(turn);
      bySession.set(key, entries);
    }
  }
  const matches: { callId: string; turn: typeof turns[number]; distance: number }[] = [];
  for (const { raw, callId, time } of unique.values()) {
    if (callIdOf(raw.runId)) continue;
    const session = sessionKeyOf(raw);
    if (!session || typeof raw.provider !== "string") continue;
    for (const model of new Set([canonicalModel(raw.model), canonicalModel(raw.upstreamModel)])) {
      if (!model) continue;
      for (const turn of bySession.get(JSON.stringify([session, raw.provider, model])) ?? []) {
        const distance = Math.abs(turn.time - time);
        if (!matched.has(turn) && distance <= duplicateMs) matches.push({ callId, turn, distance });
      }
    }
  }
  // Pair nearest first across the burst: one ACP row cannot suppress several
  // independent gateway calls sharing the same session and model.
  for (const { callId, turn } of matches.sort((a, b) => a.distance - b.distance)) {
    const candidate = unique.get(callId);
    if (candidate && !matched.has(turn)) pair(turn, candidate);
  }
  for (const { raw, callId, time } of unique.values()) {
    const row = gatewayRow(raw, time, callId, price);
    if (row) rows.push(row);
  }
  return rows.map(row => {
    const receipts = recovered.get(row);
    if (!receipts) return row;
    const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens } = sumTurnTokens(receipts);
    const priced = receipts.every(r => r.estimatedUsd !== null);
    return {
      ...row, inputScope: "uncached" as const, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens,
      callIds: [...new Set([...(row.callIds ?? []), ...receipts.map(r => r.id)])],
      requestIds: callIdsOf([...(row.requestIds ?? []), ...receipts.flatMap(r => [r.requestId, ...(r.requestIds ?? [])])]),
      upstreamReceiptIds: callIdsOf([...(row.upstreamReceiptIds ?? []), ...receipts.flatMap(r => [r.upstreamReceiptId, ...(r.upstreamReceiptIds ?? [])])]),
      model: receipts.length === 1 ? receipts[0].model ?? row.model : row.model,
      unitPrice: receipts.length === 1 ? receipts[0].unitPrice : null,
      estimatedUsd: priced ? receipts.reduce((sum, r) => sum + r.estimatedUsd!, 0) : null,
      usageStatus: priced ? "measured" as const : "unknown" as const,
    };
  }).sort(compareIsoDesc);
}
// A gateway call can belong to any step of a prompt. Only a Syn turn establishes a round.
export function observedRounds(rows: LedgerRow[]) {
  const turns = new Set<string>();
  for (const row of rows) {
    if (row.source === "account-gateway" || row.entryId === "account-gateway") continue;
    turns.add(JSON.stringify([row.entryId, row.threadId, row.turnId ?? row.id]));
  }
  return turns.size;
}
function totals(rows: TurnUsageRecord[]) {
  const values = rows.flatMap((r) => r.estimatedUsd ?? []);
  return {
    tokens: sumTurnTokens(rows),
    totalTurns: rows.length,
    measuredTurns: rows.filter((r) => r.usageStatus === "measured").length,
    unknownTurns: rows.filter((r) => r.usageStatus === "unknown").length,
    estimatedUsd: values.length ? values.reduce((a, b) => a + b, 0) : null,
  };
}
// Invert the Markdown store's calendar arithmetic, including month-end clamping.
export function billingStart(item: RenewalItem, fallback: number, now: number) {
  const due = Date.parse(item.nextDueDate);
  if (!Number.isFinite(due) || due < now || !computeNextDueDate(item.nextDueDate, item.cycle))
    return fallback;
  const day = 86400000;
  let lo = Math.floor(due / day) - 36600,
    hi = Math.floor(due / day);
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2),
      date = new Date(mid * day);
    const next = computeNextDueDate(date.toISOString().slice(0, 10), item.cycle, date);
    if (!next || Date.parse(next) >= due) hi = mid;
    else lo = mid + 1;
  }
  return lo * day <= now ? lo * day : fallback;
}
export function ledgerReport(
  rows: LedgerRow[],
  items: RenewalItem[] = [],
  periodRows: readonly TurnUsageRecord[] = rows,
  rangeStart = Date.now() - 30 * 86400000,
  now = Date.now(),
) {
  function group(key: "provider" | "account" | "model") {
    const groups = new Map<string, TurnUsageRecord[]>();
    for (const row of rows) {
      const name = row[key] ?? "未知";
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name)!.push(row);
    }
    return Object.fromEntries([...groups].map(([k, v]) => [k, totals(v)]));
  }
  const ledger = {
    ...totals(rows),
    recentTurns: rows.slice(0, 50),
    entryAccounts: tokensByEntryAccount(rows),
    byProvider: group("provider"),
    byAccount: group("account"),
    byModel: group("model"),
  };
  const matchesByItem = items.map(() => [] as TurnUsageRecord[]);
  const ambiguous: TurnUsageRecord[] = [];
  const starts = items.map((item) => billingStart(item, rangeStart, now));
  for (const row of periodRows) {
    const names = [row.account, row.accountAlias].flatMap((name) => name?.trim().toLowerCase() || []);
    const matches = items.flatMap((item, i) => (names.includes(item.name.trim().toLowerCase()) ? [i] : []));
    const time = Date.parse(row.recordedAt);
    if (matches.length === 1 && time >= starts[matches[0]] && time <= now)
      matchesByItem[matches[0]].push(row);
    else if (matches.length > 1 && time <= now && matches.some((i) => time >= starts[i])) ambiguous.push(row);
  }
  const envCnyPerUsd = Number(process.env.SYN_USAGE_CNY_PER_USD);
  const hasExplicitRate = Number.isFinite(envCnyPerUsd) && envCnyPerUsd > 0;
  const cnyPerUsd = hasExplicitRate ? envCnyPerUsd : DEFAULT_CNY_PER_USD;
  const services = items.map((item, index) => {
    const usd =
      item.monthlyCostUsd ??
      (item.monthlyCostCny !== null ? item.monthlyCostCny / cnyPerUsd : null);
    const start = starts[index];
    const recorded = totals(matchesByItem[index]);
    const periodFixedUsd = usd === null ? null : (usd * ((now - start) / 86400000)) / 30.44;
    const basis = start === rangeStart ? "所选统计期" : "台账计费周期";
    const rateNote = item.monthlyCostUsd === null && item.monthlyCostCny !== null && !hasExplicitRate
      ? `（CNY 按参考汇率 ${DEFAULT_CNY_PER_USD} 折算）`
      : "";
    return {
      periodStart: new Date(start).toISOString(),
      periodEnd: new Date(now).toISOString(),
      monthlyEquivalentUsd: usd,
      periodFixedUsd,
      valueRatio:
        periodFixedUsd && recorded.estimatedUsd !== null ? recorded.estimatedUsd / periodFixedUsd : null,
      name: item.name,
      costRaw: item.costRaw,
      monthlyCostUsd: item.monthlyCostUsd,
      monthlyCostCny: item.monthlyCostCny,
      estimatedUsd: recorded.estimatedUsd,
      unknownTurns: recorded.unknownTurns,
      note: basis + "内按账号或别名唯一匹配，固定费按本期天数折算。缺少用量或单价的项目未折算。" + rateNote,
    };
  });
  return {
    scope: "local_node" as const,
    ledger,
    renewalComparison: {
      ambiguous: totals(ambiguous),
      monthlyEquivalentUsd: services.reduce((n, s) => n + (s.monthlyEquivalentUsd ?? 0), 0),
      monthlyFixedUsd: items.reduce((n, r) => n + (r.monthlyCostUsd ?? 0), 0),
      monthlyFixedCny: items.reduce((n, r) => n + (r.monthlyCostCny ?? 0), 0),
      estimatedUsd: ledger.estimatedUsd,
      items: services,
    },
  };
}
