import type { BotRecord, SendBotMessageResponse, ThreadRecord } from "../../shared/protocol";
import { httpError, type IndexDb } from "../db";
import { matchesBindingEpoch } from "./botBindingEpoch";
import type { BotDispatchReceiptResult } from "./botDispatchReceipt";

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => "\\" + ch);
}

export function recallBotMessageResponse(opts: {
  db: IndexDb;
  id: string;
  requestId: string;
  findBot: (id: string) => BotRecord | undefined;
  findThread: (id: string) => ThreadRecord | undefined;
  lookupDispatchReceipt: (botId: string, requestId: string, opts?: { pruneDropped?: boolean }) => BotDispatchReceiptResult;
}): SendBotMessageResponse | undefined {
  const { db, id, requestId, findBot, findThread, lookupDispatchReceipt } = opts;
  const botKey = "bot:" + id;
  const liveBot = findBot(id);
  const currentEpoch = liveBot?.bindingEpoch ?? null;
  const rows = db.sql
    .prepare(
      "SELECT thread_id, run_id, response_json FROM idempotency_requests WHERE (thread_id=? OR thread_id LIKE ? ESCAPE '\\') AND request_id=?",
    )
    .all(botKey, `${escapeLike(botKey)}:%`, requestId) as Array<{
    thread_id?: unknown;
    run_id?: unknown;
    response_json?: unknown;
  }>;
  if (!rows.length) return undefined;

  let matched:
    | {
        threadKey: string;
        runId: unknown;
        saved: Partial<SendBotMessageResponse> & { threadId?: string };
        resolvedBot: BotRecord;
        resolvedThread: ThreadRecord;
        savedThreadId?: string;
      }
    | undefined;
  let foundExpiredEpoch = false;

  for (const row of rows) {
    const threadKey = String(row.thread_id ?? botKey);
    if (threadKey !== botKey && !threadKey.startsWith(`${botKey}:`)) continue;
    const keyEpoch = threadKey.startsWith(`${botKey}:`) ? threadKey.slice(botKey.length + 1) : undefined;
    let saved: (Partial<SendBotMessageResponse> & { threadId?: string }) | undefined;
    try {
      const parsed: unknown = JSON.parse(String(row.response_json ?? ""));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        saved = parsed as Partial<SendBotMessageResponse> & { threadId?: string };
      }
    } catch {
      saved = undefined;
    }
    if (!saved) {
      if (liveBot && keyEpoch !== undefined && !matchesBindingEpoch(currentEpoch, keyEpoch)) {
        foundExpiredEpoch = true;
      }
      continue;
    }
    const savedThreadId = saved.thread?.threadId ?? saved.threadId;
    const liveThread = savedThreadId ? findThread(savedThreadId) : undefined;
    const resolvedBot = liveBot ?? saved.bot;
    const resolvedThread = liveThread ?? saved.thread;
    const recordEpoch = resolvedThread?.bindingEpoch ?? saved.bot?.bindingEpoch ?? keyEpoch ?? null;
    const recordProjectId = resolvedThread?.projectId ?? saved.bot?.projectId ?? null;

    if (liveBot) {
      const epochMatches = matchesBindingEpoch(currentEpoch, recordEpoch);
      const projectMatches = !liveBot.projectId || !recordProjectId || recordProjectId === liveBot.projectId;
      if (!epochMatches || !projectMatches) {
        foundExpiredEpoch = true;
        continue;
      }
    }
    if (resolvedBot && resolvedThread) {
      matched = {
        threadKey,
        runId: row.run_id,
        saved,
        resolvedBot,
        resolvedThread,
        savedThreadId,
      };
      break;
    }
  }

  if (!matched) {
    if (foundExpiredEpoch) {
      throw httpError(409, "该请求号属于助手改绑前的旧项目绑定，已拒绝跨项目重复执行", {
        code: "REQUEST_BINDING_EPOCH_EXPIRED",
      });
    }
    return undefined;
  }

  const { threadKey, runId, saved, resolvedBot, resolvedThread, savedThreadId } = matched;
  let discarded = saved.discardedOnFailure === true;
  if (!discarded && saved.queued) {
    const receipt = lookupDispatchReceipt(id, requestId, { pruneDropped: false });
    if (!receipt?.found) {
      discarded = true;
      db.transaction(() => {
        const markStmt = db.sql.prepare(
          `UPDATE idempotency_requests SET response_json =
            json_set(response_json,'$.queued',json('false'),'$.discardedOnFailure',json('true'))
            WHERE thread_id=? AND request_id=?`,
        );
        markStmt.run(threadKey, requestId);
        if (savedThreadId) markStmt.run(savedThreadId, requestId);
      });
    } else {
      saved.queued = receipt.queued;
    }
  }
  if (discarded) {
    return {
      bot: resolvedBot,
      thread: resolvedThread,
      runId: saved.runId ?? String(runId ?? requestId),
      queued: false,
      steered: false,
      deduplicated: true,
      discardedOnFailure: true,
      activeThreadId: liveBot ? (liveBot.activeThreadId ?? null) : (saved.activeThreadId ?? resolvedThread.threadId),
    };
  }
  return {
    ...saved,
    bot: resolvedBot,
    thread: resolvedThread,
    runId: saved.runId ?? String(runId ?? requestId),
    queued: Boolean(saved.queued),
    deduplicated: true,
    activeThreadId: liveBot ? (liveBot.activeThreadId ?? null) : (saved.activeThreadId ?? resolvedThread.threadId),
  };
}
