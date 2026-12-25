import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { TranscriptStore } from "../transcriptStore";
import type { IndexDb } from "../db";
import type { EngineHost, TurnRequest } from "./types";

type Queue = { req: TurnRequest; runId: string }[];
type HeldLockToken = { active: boolean };
const locks = new WeakMap<EngineHost, Map<string, Promise<void>>>();
const heldLocks = new AsyncLocalStorage<Map<EngineHost, Map<string, HeldLockToken>>>();

export function serializeQueue<T>(host: EngineHost, id: string, action: () => Promise<T>): Promise<T> {
  // Re-entrant calls within the same active serialized action (e.g. mutateQueue -> steerMessage -> clearCancelledQueue)
  // already own this thread's queue lock; chaining onto our own tail would self-deadlock.
  // The per-acquisition active flag is cleared in `finally` so detached descendants (e.g. `void host.launch(...)`)
  // inheriting the ALS context can NEVER bypass a later lock holder.
  if (heldLocks.getStore()?.get(host)?.get(id)?.active === true) {
    return action();
  }
  const byThread = locks.get(host) ?? new Map<string, Promise<void>>();
  locks.set(host, byThread);
  const runWithHeld = () => {
    const nextHeld = new Map<EngineHost, Map<string, HeldLockToken>>();
    for (const [k, v] of heldLocks.getStore() ?? []) nextHeld.set(k, new Map(v));
    const ids = nextHeld.get(host) ?? new Map<string, HeldLockToken>();
    const ownership: HeldLockToken = { active: true };
    ids.set(id, ownership);
    nextHeld.set(host, ids);
    return heldLocks.run(nextHeld, async () => {
      try {
        return await action();
      } finally {
        ownership.active = false;
      }
    });
  };
  const result = (byThread.get(id) ?? Promise.resolve()).then(runWithHeld);
  const cleanup = () => { if (byThread.get(id) === tail) byThread.delete(id); };
  const tail = result.then(cleanup, cleanup);
  byThread.set(id, tail);
  return result;
}

function directory(dir: string) {
  return path.join(dir, "modules", "conversations", "queues");
}

export function persistQueue(dir: string, threadId: string, queue: Queue,
  maintenance?: { botId: string; requestId: string }) {
  const root = directory(dir);
  // Isolate each maintenance request without replacing the real thread identity.
  const key = maintenance ? JSON.stringify([threadId, maintenance.botId, maintenance.requestId]) : threadId;
  const file = path.join(root, createHash("sha256").update(key).digest("hex") + ".json");
  if (!queue.length) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID();
  try {
    // Store the original request, never the expanded workflow instructions.
    const entries = queue.map(({ req: { workflows: _expanded, ...req }, runId }) => ({ req, runId }));
    fs.writeFileSync(tmp, JSON.stringify({ threadId, botId: maintenance?.botId, entries }), { mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function markUndelivered(db: IndexDb, id: string, requestId: string) {
  db.sql.prepare(`UPDATE idempotency_requests SET response_json =
    json_set(response_json,'$.queued',json('false'),'$.discardedOnFailure',json('true'))
    WHERE thread_id=? AND request_id=? AND json_extract(response_json,'$.queued')=1`).run(id, requestId);
}

export function clearCancelledQueue(host: EngineHost, id: string, releaseReceipts = false) {
  if (!host.dir || host.isDisposed()) return;
  const queue = host.queues.get(id);
  if (queue?.length) {
    const thread = host.db.thread(id);
    const botId = thread.botId ?? (thread.originKind === "bot" ? thread.originId : undefined);
    const keys = botId ? [id, "bot:" + botId] : [id];
    host.db.transaction(() => {
      const forget = releaseReceipts
        ? host.db.sql.prepare("DELETE FROM idempotency_requests WHERE thread_id=? AND request_id=?")
        : undefined;
      for (const { req } of queue) {
        for (const key of keys) {
          if (forget) forget.run(key, req.requestId);
          else markUndelivered(host.db, key, req.requestId);
        }
      }
    });
  }
  persistQueue(host.dir, id, []);
  // A mutation already in flight may finish writing after the synchronous clear.
  if (locks.get(host)?.has(id)) {
    return serializeQueue(host, id, async () => {
      if (!host.isDisposed() && !host.queues.get(id)?.length) persistQueue(host.dir, id, []);
    });
  }
}

// A restart loses the live session and its permission context. Keep the body
// for recovery, but never automatically replay a command in another session.
export function reconcileInterruptedQueues(dir: string, db: IndexDb, store?: TranscriptStore) {
  const root = directory(dir);
  if (!fs.existsSync(root)) return;
  for (const name of fs.readdirSync(root)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const file = path.join(root, name);
    try {
      const journal = JSON.parse(fs.readFileSync(file, "utf8"));
      const entries: Queue = journal.entries;
      let threadId: string = journal.threadId;
      let botId: string | undefined = journal.botId;
      if (threadId.startsWith("maintenance:") && entries.length === 1) {
        // Older journals used the storage key in place of the thread ID.
        botId = threadId.slice("maintenance:".length, -1 - entries[0].req.requestId.length);
        const bot = db.bot(botId);
        const target = bot.activeThreadId ?? bot.previousThreadId;
        if (!target) throw Error("找不到维护队列对应的会话");
        threadId = target;
      }
      const thread = db.thread(threadId);
      botId ??= thread.botId ?? (thread.originKind === "bot" ? thread.originId : undefined) ?? undefined;
      const delivered = new Set(store?.read(threadId).map(item => item.itemId));
      const receipt = db.sql.prepare("SELECT response_json FROM idempotency_requests WHERE thread_id=? AND request_id=?");
      const accepted = (id: string, requestId: string) => {
        const saved = receipt.get(id, requestId);
        return saved && JSON.parse(String(saved.response_json)).queued === false;
      };
      db.transaction(() => {
        let interrupted = false;
        for (const { req: { requestId }, runId } of entries) {
          const botKey = botId && "bot:" + botId;
          if (delivered.has(requestId) || accepted(threadId, requestId) || (botKey && accepted(botKey, requestId))) continue;
          interrupted = true;
          markUndelivered(db, threadId, requestId);
          if (botKey) {
            markUndelivered(db, botKey, requestId);
            // Maintenance may have crashed before the engine created a receipt.
            if (journal.botId || journal.threadId !== threadId) {
              db.sql.prepare(`INSERT OR IGNORE INTO idempotency_requests
                (thread_id,request_id,run_id,response_json,created_at) VALUES(?,?,?,?,?)`)
                .run(botKey, requestId, runId, JSON.stringify({ threadId, queued: false, discardedOnFailure: true }), new Date().toISOString());
            }
          }
        }
        if (!interrupted) return;
        const message = "内核重启，排队消息未投递，请重新发送";
        const previous = thread.errorMessage;
        if (!previous?.includes(message)) {
          db.update(threadId, { status: "error", queuedCount: 0, errorMessage: previous ? previous + " " + message : message });
          store?.append({ type: "system_error", threadId, itemId: randomUUID(), createdAt: new Date().toISOString(), message });
        }
      });
      fs.renameSync(file, file + "." + randomUUID() + ".undelivered");
    } catch (error) {
      console.warn("[queue] 无法核对中断的队列", name, error);
    }
  }
}

export function discardPending(host: EngineHost, id: string, failed?: Queue[number]) {
  if (host.isDisposed()) return;
  const queue = host.queues.get(id) ?? [];
  host.db.transaction(() => {
    if (failed) markUndelivered(host.db, id, failed.req.requestId);
    for (const { req } of queue) markUndelivered(host.db, id, req.requestId);
  });
  persistQueue(host.dir, id, []);
}
