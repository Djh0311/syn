import type { BotRecord } from "../../shared/protocol";
import type { IndexDb } from "../db";
import type { TranscriptStore } from "../transcriptStore";

export type BotDispatchReceiptResult =
  | { found: true; threadId: string | null; runId: string; queued: boolean; source: "bot" | "thread" }
  | { found: false; droppedFromQueue: true }
  | null;

export function lookupBotDispatchReceipt(opts: {
  db: IndexDb;
  store: TranscriptStore;
  botId: string;
  requestId: string;
  findBot: (id: string) => BotRecord | undefined;
  hasDispatchedItem?: (threadId: string, requestId: string) => boolean;
  isRequestInQueue?: (threadId: string, requestId: string) => boolean;
  pruneDropped?: boolean;
}): BotDispatchReceiptResult {
  const { db, store, botId, requestId, findBot, hasDispatchedItem, isRequestInQueue } = opts;
  const pruneDropped = opts.pruneDropped ?? true;
  const cleanReqId = requestId.trim();
  if (!cleanReqId) return null;
  const stmt = db.sql.prepare(
    "SELECT run_id, response_json FROM idempotency_requests WHERE thread_id=? AND request_id=?",
  );
  const hasDispatched = (tid: string): boolean => {
    if (hasDispatchedItem) return hasDispatchedItem(tid, cleanReqId);
    try {
      return store.read(tid).some((item) => item.itemId === cleanReqId);
    } catch (err) {
      console.warn(`[BotManager] lookupDispatchReceipt transcript check failed for thread=${tid}:`, err);
      return false;
    }
  };
  const botRow = stmt.get("bot:" + botId, cleanReqId) as
    | { run_id?: unknown; response_json?: unknown }
    | undefined;
  if (botRow) {
    let threadId: string | null = null;
    let queued = false;
    try {
      const parsed = JSON.parse(String(botRow.response_json ?? "{}")) as {
        thread?: { threadId?: string };
        threadId?: string;
        queued?: boolean;
        discardedOnFailure?: boolean;
      };
      if (parsed.discardedOnFailure) {
        if (pruneDropped) {
          const forget = db.sql.prepare("DELETE FROM idempotency_requests WHERE thread_id=? AND request_id=?");
          forget.run("bot:" + botId, cleanReqId);
          const tid = parsed.thread?.threadId ?? parsed.threadId;
          if (tid) forget.run(tid, cleanReqId);
        }
        return { found: false, droppedFromQueue: true };
      }
      threadId = parsed.thread?.threadId ?? parsed.threadId ?? null;
      queued = Boolean(parsed.queued);
    } catch (err) {
      console.warn(`[BotManager] lookupDispatchReceipt parse failed for bot=${botId}:`, err);
    }
    if (queued && threadId) {
      const threadRow = stmt.get(threadId, cleanReqId) as { response_json?: unknown } | undefined;
      let discardedOnFailure = false;
      if (threadRow) {
        try {
          const parsedThread = JSON.parse(String(threadRow.response_json ?? "{}")) as {
            queued?: boolean;
            discardedOnFailure?: boolean;
          };
          if (parsedThread.discardedOnFailure === true) discardedOnFailure = true;
          else if (parsedThread.queued === false) queued = false;
        } catch (err) {
          console.warn(`[BotManager] lookupDispatchReceipt thread parse failed for thread=${threadId}:`, err);
        }
      }
      if (discardedOnFailure) {
        if (pruneDropped) {
          const forget = db.sql.prepare("DELETE FROM idempotency_requests WHERE thread_id=? AND request_id=?");
          forget.run("bot:" + botId, cleanReqId);
          forget.run(threadId, cleanReqId);
        }
        return { found: false, droppedFromQueue: true };
      }
      if (queued && hasDispatched(threadId)) {
        queued = false;
      }
      if (queued && isRequestInQueue && (!threadRow || !isRequestInQueue(threadId, cleanReqId))) {
        if (pruneDropped) {
          const forget = db.sql.prepare("DELETE FROM idempotency_requests WHERE thread_id=? AND request_id=?");
          forget.run("bot:" + botId, cleanReqId);
          forget.run(threadId, cleanReqId);
        }
        return { found: false, droppedFromQueue: true };
      }
    }
    return {
      found: true,
      threadId,
      runId: String(botRow.run_id ?? cleanReqId),
      queued,
      source: "bot",
    };
  }

  const candidateThreadIds = new Set<string>();
  const bot = findBot(botId);
  if (bot?.activeThreadId) candidateThreadIds.add(bot.activeThreadId);
  if (bot?.previousThreadId) candidateThreadIds.add(bot.previousThreadId);
  for (const t of db.threads()) {
    if (t.botId === botId || (t.originKind === "bot" && t.originId === botId)) {
      candidateThreadIds.add(t.threadId);
    }
  }
  for (const tid of candidateThreadIds) {
    const row = stmt.get(tid, cleanReqId) as { run_id?: unknown; response_json?: unknown } | undefined;
    if (row) {
      let queued = false;
      let discardedOnFailure = false;
      try {
        const parsed = JSON.parse(String(row.response_json ?? "{}")) as {
          queued?: boolean;
          discardedOnFailure?: boolean;
        };
        discardedOnFailure = parsed.discardedOnFailure === true;
        queued = !discardedOnFailure && Boolean(parsed.queued);
      } catch (err) {
        console.warn(`[BotManager] lookupDispatchReceipt thread parse failed for thread=${tid}:`, err);
      }
      if (discardedOnFailure) {
        if (pruneDropped) {
          db.sql.prepare("DELETE FROM idempotency_requests WHERE thread_id=? AND request_id=?").run(tid, cleanReqId);
        }
        return { found: false, droppedFromQueue: true };
      }
      if (queued && hasDispatched(tid)) {
        queued = false;
      }
      if (queued && isRequestInQueue && !isRequestInQueue(tid, cleanReqId)) {
        if (pruneDropped) {
          db.sql.prepare("DELETE FROM idempotency_requests WHERE thread_id=? AND request_id=?").run(tid, cleanReqId);
        }
        return { found: false, droppedFromQueue: true };
      }
      return {
        found: true,
        threadId: tid,
        runId: String(row.run_id ?? cleanReqId),
        queued,
        source: "thread",
      };
    }
  }
  return null;
}
